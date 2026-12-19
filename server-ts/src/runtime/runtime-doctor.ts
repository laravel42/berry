import type { Sql } from '../db/pool.ts';
import type { Sealer } from '../integrations/sealing.ts';
import type { Logger } from '../observability/log.ts';
import { recordDoctorResult } from '../runs/runtime-health.ts';
import { awsRegion, isAiRuntimeId, isApiTokenRuntime, takesBaseUrl, takesRegion } from './ai-runtime-catalog.ts';
import { listApiTokenModels } from './api-token-runtimes.ts';
import type { RuntimeControlRequest, RuntimeControlResponse } from './envelope.ts';
import { lmStudioBaseUrl } from './lmstudio-endpoint.ts';
import { runtimeSessionIdFor } from './session-id.ts';
import { WORKSTATION_CLI_LOGINS, isWorkstationCli } from './workstation-cli-logins.ts';

/**
 * Checks that an AI runtime can do Berry's work, before a task finds out it
 * cannot.
 *
 * - A workstation CLI gets the doctor run (agents/runtime/adapters/doctor.ts):
 *   one real, tiny CLI run that must call a Berry tool.
 * - An API-key provider must still accept its stored key and list a model.
 *
 * The result is kept on the runtime's health record (migration 268). A failure
 * pauses the runtime's queued runs; a pass resumes them.
 */

type RuntimeControl = (request: RuntimeControlRequest, signal?: AbortSignal) => Promise<RuntimeControlResponse>;

export interface DoctorDeps {
   sql: Sql;
   runtimeControl?: RuntimeControl | undefined;
   sealer?: Sealer | null | undefined;
   fetch?: typeof fetch;
   log?: Logger;
}

export interface DoctorConnection {
   id: string;
   workspaceId: string;
   runtimeId: string;
   accountId: string | null;
   accountName: string | null;
   metadata: Record<string, unknown>;
   sealed: Buffer | null;
}

export interface DoctorOutcome {
   passed: boolean;
   message: string | null;
   version: string | null;
}

/** A doctor run is a real CLI turn; give it room, but not forever. */
const DOCTOR_CONTROL_MS = 5 * 60_000;

export async function doctorConnection(deps: DoctorDeps, connection: DoctorConnection, model: string | null = null): Promise<DoctorOutcome> {
   const outcome = await check(deps, connection, model).catch(
      (error: unknown): DoctorOutcome => ({
         passed: false,
         message: error instanceof Error ? error.message : 'The check could not run.',
         version: null,
      })
   );
   await recordDoctorResult(deps.sql, {
      workspaceId: connection.workspaceId,
      runtimeKey: connection.runtimeId,
      passed: outcome.passed,
      message: outcome.message,
      version: outcome.version,
   });
   return outcome;
}

async function check(deps: DoctorDeps, connection: DoctorConnection, model: string | null): Promise<DoctorOutcome> {
   const runtimeId = connection.runtimeId;
   if (isWorkstationCli(runtimeId)) {
      if (!deps.runtimeControl) {
         return { passed: false, message: 'The workstation process that runs this CLI is not available.', version: null };
      }
      const result = await deps.runtimeControl(
         {
            runtimeSessionId: runtimeSessionIdFor(`ai-runtime-doctor:${connection.id}`),
            operation: 'doctor',
            runtimeId,
            credential: {
               type: 'oauth',
               token: WORKSTATION_CLI_LOGINS[runtimeId].token,
               accountId: connection.accountId,
               accountName: connection.accountName,
            },
            model,
         },
         AbortSignal.timeout(DOCTOR_CONTROL_MS)
      );
      if ('error' in result) return { passed: false, message: result.error.message, version: null };
      return result.doctor ?? { passed: false, message: 'The runtime did not answer the check.', version: null };
   }
   if (isAiRuntimeId(runtimeId) && isApiTokenRuntime(runtimeId)) {
      const token = connection.sealed && deps.sealer ? deps.sealer.open(connection.sealed) : null;
      if (connection.sealed && !deps.sealer) {
         return { passed: false, message: 'This deployment cannot open the stored API token.', version: null };
      }
      const baseUrl =
         takesBaseUrl(runtimeId) && typeof connection.metadata.baseUrl === 'string'
            ? (lmStudioBaseUrl(connection.metadata.baseUrl) ?? undefined)
            : undefined;
      const region =
         takesRegion(runtimeId) && typeof connection.metadata.region === 'string'
            ? (awsRegion(connection.metadata.region) ?? undefined)
            : undefined;
      if (takesRegion(runtimeId) && !region) return { passed: false, message: 'Reconnect with the AWS Region the key was made for.', version: null };
      const models = await listApiTokenModels(runtimeId, token, deps.fetch ?? fetch, baseUrl, region);
      if (models.length === 0) return { passed: false, message: 'The provider accepted the key but offers it no model to call.', version: null };
      return { passed: true, message: null, version: null };
   }
   // Berry's own image and anything without a check of its own.
   return { passed: true, message: null, version: null };
}

/** Everything connected now, across workspaces, for the monitor. */
async function connectedRuntimes(sql: Sql): Promise<(DoctorConnection & { checkedAt: Date | null; recordedVersion: string | null })[]> {
   const rows = await sql`
      SELECT DISTINCT ON (c.workspace_id, c.runtime_key)
             c.id, c.workspace_id, c.runtime_key, c.external_account_id, c.external_account_name, c.metadata,
             c.credential_sealed, h.doctor_checked_at, h.version
        FROM ai_runtime_connections AS c
        LEFT JOIN ai_runtime_health AS h ON h.workspace_id = c.workspace_id AND h.runtime_key = c.runtime_key
       WHERE c.status = 'connected'
       ORDER BY c.workspace_id, c.runtime_key, c.connected_at DESC`;
   return rows.map((row) => ({
      id: row.id as string,
      workspaceId: row.workspace_id as string,
      runtimeId: row.runtime_key as string,
      accountId: (row.external_account_id as string | null) ?? null,
      accountName: (row.external_account_name as string | null) ?? null,
      metadata: (row.metadata as Record<string, unknown> | null) ?? {},
      sealed: (row.credential_sealed as Buffer | null) ?? null,
      checkedAt: row.doctor_checked_at ? new Date(row.doctor_checked_at as string) : null,
      recordedVersion: (row.version as string | null) ?? null,
   }));
}

/** How often the monitor looks; a runtime is doctored when due, not on every look. */
const LOOK_EVERY_MS = 60 * 60_000;
/** The daily canary. */
const DOCTOR_EVERY_MS = 24 * 60 * 60_000;

/**
 * The canary: once an hour, doctors every connected runtime whose last check
 * is a day old, or whose CLI reports a version other than the one last
 * checked, so a CLI release that breaks Berry pauses the runtime before
 * tasks reach it. Returns a stop function.
 */
export function startRuntimeDoctorMonitor(deps: DoctorDeps): () => void {
   let stopped = false;
   let running = false;
   const look = async () => {
      if (stopped || running) return;
      running = true;
      try {
         const versions = new Map<string, string | null>();
         for (const connection of await connectedRuntimes(deps.sql)) {
            if (stopped) return;
            const due = connection.checkedAt === null || Date.now() - connection.checkedAt.getTime() >= DOCTOR_EVERY_MS;
            let changed = false;
            if (!due && isWorkstationCli(connection.runtimeId) && deps.runtimeControl) {
               if (!versions.has(connection.runtimeId)) versions.set(connection.runtimeId, await cliVersion(deps.runtimeControl, connection.runtimeId));
               const current = versions.get(connection.runtimeId) ?? null;
               changed = current !== null && connection.recordedVersion !== null && current !== connection.recordedVersion;
            }
            if (!due && !changed) continue;
            const outcome = await doctorConnection(deps, connection);
            deps.log?.info('ai runtime doctor', {
               workspaceId: connection.workspaceId,
               runtime: connection.runtimeId,
               passed: outcome.passed,
               reason: changed ? 'version_changed' : 'daily',
            });
         }
      } catch (error) {
         deps.log?.warn('ai runtime doctor monitor failed', { error: error instanceof Error ? error.message : String(error) });
      } finally {
         running = false;
      }
   };
   const first = setTimeout(() => void look(), 60_000);
   const timer = setInterval(() => void look(), LOOK_EVERY_MS);
   first.unref();
   timer.unref();
   return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
   };
}

async function cliVersion(control: RuntimeControl, runtimeId: string): Promise<string | null> {
   try {
      const result = await control(
         { runtimeSessionId: runtimeSessionIdFor(`ai-runtime-version:${runtimeId}`), operation: 'availability', runtimeId, credential: null },
         AbortSignal.timeout(15_000)
      );
      return 'availability' in result ? (result.availability?.version ?? null) : null;
   } catch {
      return null;
   }
}
