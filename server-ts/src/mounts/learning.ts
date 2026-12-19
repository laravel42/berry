import { Hono } from 'hono';
import { z } from 'zod';
import type { SessionService } from '../auth/sessions.ts';
import type { Sql } from '../db/pool.ts';
import { json } from '../http/app.ts';
import { readJson } from './zod-body.ts';
import { ApiError } from '../http/errors.ts';
import type { Mount } from '../http/registry.ts';
import { LESSON_MIN_HITS } from '../runs/learning.ts';
import { mountWorkspaceScope, type ScopedVariables } from './shared.ts';

/**
 * `/api/v1/learning`: what Berry learned from this workspace's runs.
 *
 * - `GET /:workspaceId` — per-model outcomes and costs, the lessons each
 *   repository keeps (and whether runs are given them), the latest runs'
 *   waste patterns with evidence, and what the observer did.
 * - `PATCH /:workspaceId/lessons` — a person switches a lesson off or back
 *   on. A dismissed lesson is kept, and never sent to a run.
 *
 * Read with `product.read`; changing what runs are told needs
 * `settings.write`. Everything is scoped to the workspace by the guard and by
 * each query's own predicate.
 */

export interface LearningMountOptions {
   sessions: SessionService;
   sql: Sql;
}

export function learningMounts(options: LearningMountOptions): Mount[] {
   return [{ prefix: '/api/v1/learning', handler: learningRoute(options) }];
}

const lessonPatch = z.strictObject({
   repository: z.string().min(1).max(300),
   kind: z.string().min(1).max(60),
   dismissed: z.boolean(),
});

function learningRoute(options: LearningMountOptions): Hono<{ Variables: ScopedVariables }> {
   const route = new Hono<{ Variables: ScopedVariables }>();
   mountWorkspaceScope(route, options);

   route.get('/:workspaceId', async (context) => {
      const db = context.get('scoped');
      db.authorize('product.read');
      const [models, lessons, insights, actions] = await Promise.all([
         db.list(async (q) => q.sql`
            SELECT model, runtime_key, runs, succeeded, failed, cancelled, total_tokens, total_duration_ms,
                   total_command_ms, thinking_chars, max_gap_seconds, input_tokens, cache_read_tokens, updated_at
              FROM run_model_stats WHERE workspace_id = ${q.workspaceId}
             ORDER BY runs DESC, model ASC LIMIT 50`),
         db.list(async (q) => q.sql`
            SELECT repository, kind, lesson, hits, evidence, dismissed_at, first_seen_at, last_seen_at
              FROM repository_lessons WHERE workspace_id = ${q.workspaceId}
             ORDER BY hits DESC, last_seen_at DESC LIMIT 200`),
         db.list(async (q) => q.sql`
            SELECT n.run_id, n.repository, n.model, n.runtime_key, n.status, n.duration_ms, n.steps, n.commands,
                   n.command_ms, n.max_gap_seconds, n.thinking_chars, n.findings, n.created_at, n.input_tokens, n.cache_read_tokens,
                   b.settings->>'issuePrefix' AS prefix, i.number AS issue_number, i.title AS issue_title
              FROM run_insights n
              JOIN runs r ON r.id = n.run_id
              LEFT JOIN issues i ON i.id = r.issue_id
              LEFT JOIN workspaces b ON b.id = n.workspace_id
             WHERE n.workspace_id = ${q.workspaceId}
             ORDER BY n.created_at DESC LIMIT 50`),
         db.list(async (q) => q.sql`
            SELECT id, run_id, kind, detail, created_at FROM learning_actions
             WHERE workspace_id = ${q.workspaceId}
             ORDER BY created_at DESC LIMIT 50`),
      ]);
      return json({
         models: models.map((row) => {
            const runs = Number(row.runs) || 0;
            return {
               model: row.model,
               runtime: row.runtime_key,
               runs,
               succeeded: Number(row.succeeded),
               failed: Number(row.failed),
               cancelled: Number(row.cancelled),
               successRate: runs > 0 ? Number(row.succeeded) / runs : null,
               averageTokens: runs > 0 ? Math.round(Number(row.total_tokens) / runs) : null,
               averageDurationMs: runs > 0 ? Math.round(Number(row.total_duration_ms) / runs) : null,
               averageCommandMs: runs > 0 ? Math.round(Number(row.total_command_ms) / runs) : null,
               averageThinkingChars: runs > 0 ? Math.round(Number(row.thinking_chars) / runs) : null,
               worstSilenceSeconds: Number(row.max_gap_seconds),
               ...cacheShare(Number(row.input_tokens), Number(row.cache_read_tokens)),
               updatedAt: row.updated_at,
            };
         }),
         lessons: lessons.map((row) => ({
            repository: row.repository,
            kind: row.kind,
            lesson: row.lesson,
            hits: Number(row.hits),
            evidence: row.evidence,
            dismissed: row.dismissed_at !== null,
            // What the next run on the repository is actually told.
            givenToRuns: row.dismissed_at === null && Number(row.hits) >= LESSON_MIN_HITS,
            firstSeenAt: row.first_seen_at,
            lastSeenAt: row.last_seen_at,
         })),
         runs: insights.map((row) => ({
            runId: row.run_id,
            task: row.issue_number != null ? { identifier: `${row.prefix ?? 'TASK'}-${row.issue_number}`, title: row.issue_title } : null,
            repository: row.repository,
            model: row.model,
            runtime: row.runtime_key,
            status: row.status,
            durationMs: Number(row.duration_ms),
            steps: row.steps,
            commands: row.commands,
            commandMs: Number(row.command_ms),
            worstSilenceSeconds: row.max_gap_seconds,
            thinkingChars: Number(row.thinking_chars),
            ...cacheShare(Number(row.input_tokens), Number(row.cache_read_tokens)),
            findings: row.findings,
            recordedAt: row.created_at,
         })),
         actions: actions.map((row) => ({ id: row.id, runId: row.run_id, kind: row.kind, detail: row.detail, at: row.created_at })),
      });
   });

   route.patch('/:workspaceId/lessons', async (context) => {
      const db = context.get('scoped');
      const input = await readJson(context, lessonPatch);
      const updated = await db.mutate('settings.write', async (tx, ctx) => tx`
         UPDATE repository_lessons
            SET dismissed_at = CASE WHEN ${input.dismissed}::boolean THEN now() ELSE NULL END
          WHERE workspace_id = ${ctx.workspaceId} AND repository = ${input.repository} AND kind = ${input.kind}
         RETURNING repository, kind, dismissed_at`);
      if (updated.length === 0) throw ApiError.notFound('Lesson');
      return json({ repository: input.repository, kind: input.kind, dismissed: input.dismissed });
   });

   return route;
}

/** Below this much input, a cache share says nothing yet. */
const CACHE_EVIDENCE_TOKENS = 100_000;

/**
 * How much of the prompt the provider served from its cache. A runtime that
 * does not cache resends the whole conversation on every step, so its steps
 * slow down as a run goes on: `notCaching` says so once there is enough input
 * to tell.
 */
export function cacheShare(inputTokens: number, cachedTokens: number): { cachedShare: number | null; notCaching: boolean } {
   const total = inputTokens + cachedTokens;
   if (total <= 0) return { cachedShare: null, notCaching: false };
   const share = cachedTokens / total;
   return { cachedShare: Math.round(share * 1000) / 1000, notCaching: total >= CACHE_EVIDENCE_TOKENS && share < 0.1 };
}
