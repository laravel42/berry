import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from '@strands-agents/sdk';
import { z } from 'zod';
import { taskEnvelopeSchema, type TaskEnvelope } from '../../../runtime/envelope.ts';
import { RuntimeAdapterError, type AgentProcessAdapter, type RuntimeCredential } from './types.ts';

/**
 * The runtime doctor: one real, tiny run of the CLI through the adapter's own
 * `start`, the path every task takes, with a single Berry tool to call.
 *
 * It passes only if the CLI listed Berry's tools and called the probe tool.
 * That proves, for the CLI version installed today, everything a task needs
 * from it: the login works, the CLI accepts the config Berry writes, starts
 * Berry's MCP bridge, and lets the model call a Berry tool. On 2026-12-18
 * each of those broke in turn with a Vibe release, and every task found out
 * one at a time. It costs one small model call on the person's subscription,
 * so it runs when a runtime is connected, when its CLI version changes, on a
 * person's request, and once a day.
 */

export const DOCTOR_TOOL = 'ping_berry';
export const DOCTOR_REPLY = 'pong-berry-doctor';
const DOCTOR_TIMEOUT_MS = 3 * 60_000;

export interface DoctorResult {
   passed: boolean;
   message: string | null;
   version: string | null;
}

export async function runDoctor(
   adapter: AgentProcessAdapter,
   credential: RuntimeCredential | null,
   model: string | null
): Promise<DoctorResult> {
   const availability = await adapter.checkAvailability().catch(() => null);
   const version = availability?.version ?? null;
   if (!availability?.available) {
      return { passed: false, message: availability?.reason ?? `${adapter.identity.name} is not available on this machine.`, version };
   }
   if (!credential) return { passed: false, message: `Connect ${adapter.identity.name} before checking it.`, version };

   let called = false;
   const probe = tool({
      name: DOCTOR_TOOL,
      description: 'Berry’s health check. Call it once, with no arguments.',
      inputSchema: z.object({}),
      callback: async () => {
         called = true;
         return DOCTOR_REPLY;
      },
   });
   const directory = await mkdtemp(join(tmpdir(), 'berry-doctor-'));
   const controller = new AbortController();
   const timer = setTimeout(() => controller.abort(new Error('the doctor run took too long')), DOCTOR_TIMEOUT_MS);
   timer.unref();
   try {
      await adapter.start({
         envelope: doctorEnvelope(adapter, credential, model),
         credential,
         workingDirectory: directory,
         stateDirectory: join(directory, '.state'),
         tools: [probe],
         emit: () => undefined,
         signal: controller.signal,
      });
      if (!called) {
         return {
            passed: false,
            message: `${adapter.identity.name} loaded Berry’s tools but did not call ${DOCTOR_TOOL} when asked to.`,
            version,
         };
      }
      return { passed: true, message: null, version };
   } catch (cause) {
      const message =
         controller.signal.aborted && !called
            ? `${adapter.identity.name} did not finish the check within ${DOCTOR_TIMEOUT_MS / 60_000} minutes.`
            : cause instanceof RuntimeAdapterError || cause instanceof Error
              ? cause.message
              : 'The check failed.';
      // A CLI that called the tool and then stumbled still works with Berry.
      return { passed: called, message: called ? null : message.slice(0, 2000), version };
   } finally {
      clearTimeout(timer);
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
   }
}

function doctorEnvelope(adapter: AgentProcessAdapter, credential: RuntimeCredential, model: string | null): TaskEnvelope {
   const runId = `doctor-${randomBytes(8).toString('hex')}`;
   return taskEnvelopeSchema.parse({
      kind: 'agent',
      runtime: {
         id: adapter.identity.id,
         executionMode: 'agent_process',
         provider: adapter.identity.provider,
         billing: adapter.identity.billing,
         model: model ?? 'default',
         credential,
      },
      runId,
      sessionKey: `doctor:${runId}`,
      runtimeSessionId: `berry-doctor-${randomBytes(16).toString('hex')}`,
      agent: {
         name: 'Berry doctor',
         instructions: 'You are checking that Berry’s tools work. Do exactly what the task says and nothing else.',
         model: model ?? 'default',
         skills: [],
         mcpServers: [],
         permissions: [],
         tools: null,
         maxTokens: null,
         temperature: null,
      },
      task: {
         prompt: `Call the tool named ${DOCTOR_TOOL} exactly once, with no arguments. Then reply with the single word DONE. Do not do anything else.`,
         issue: null,
         comments: [],
         dependencies: [],
         projectResources: [],
         priorWork: null,
      },
      transcript: [],
      repo: null,
      completion: null,
      env: {},
      berry: { apiUrl: 'http://127.0.0.1:9', token: 'doctor' },
   });
}
