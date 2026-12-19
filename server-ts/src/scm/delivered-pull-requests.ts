import type { Sql } from '../db/pool.ts';
import type { GitHubClient } from '../integrations/github.ts';
import type { Logger } from '../observability/log.ts';
import type { Run } from '../runs/ledger.ts';
import { onRunTerminal } from '../runs/terminal-hooks.ts';
import type { GitHubEvents } from './github-events.ts';

/**
 * Links the pull request a run delivered to its task, from the delivery
 * itself.
 *
 * A task's pull requests are listed from rows the GitHub webhook writes. A
 * server GitHub cannot reach, such as one on localhost, never receives that
 * webhook, so a run that opened or updated a pull request left its task with
 * none listed (TEA-10, laravel42/berry#72, 2026-12-19). When a run ends this
 * reads the pull request its delivery names from GitHub and records it the
 * way the webhook would (GitHubEvents.recordDelivered), including the link to
 * the task and the board update.
 */
export interface DeliveredPullRequestDeps {
   sql: Sql;
   /** A GitHub client with the workspace's credential for this owner. */
   github: (workspaceId: string, owner: string) => Promise<Pick<GitHubClient, 'pullRequestObject'>>;
   events: Pick<GitHubEvents, 'recordDelivered'>;
   log?: Logger;
}

/** `https://github.com/owner/name/pull/72` → its parts; null for anything else. */
export function githubPullRequestRef(url: unknown): { owner: string; name: string; number: number } | null {
   if (typeof url !== 'string') return null;
   const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(url.trim());
   if (!match) return null;
   const number = Number(match[3]);
   return Number.isSafeInteger(number) && number > 0 ? { owner: match[1]!, name: match[2]!, number } : null;
}

/** The pull request URL the run's last delivery names, if it named one. */
export async function deliveredPullRequestUrl(sql: Sql, runId: string): Promise<string | null> {
   const [row] = await sql`
      SELECT payload->'pullRequest'->>'url' AS url FROM run_events
       WHERE run_id = ${runId} AND event_type = 'run.delivered'
       ORDER BY sequence DESC LIMIT 1`;
   return (row?.url as string | null | undefined) ?? null;
}

export async function linkDeliveredPullRequest(deps: DeliveredPullRequestDeps, run: Pick<Run, 'id' | 'workspaceId' | 'kind' | 'issueId'>): Promise<boolean> {
   if (run.kind !== 'agent' || !run.issueId) return false;
   const ref = githubPullRequestRef(await deliveredPullRequestUrl(deps.sql, run.id));
   if (!ref) return false;
   const client = await deps.github(run.workspaceId, ref.owner);
   const pull = await client.pullRequestObject(ref.owner, ref.name, ref.number);
   const result = await deps.events.recordDelivered(run.workspaceId, pull);
   deps.log?.info('linked a delivered pull request', { runId: run.id, pullRequest: ref.number, applied: result.applied, reason: result.reason });
   return result.applied;
}

/** Registers the hook; returns a function that removes it. */
export function linkDeliveredPullRequests(deps: DeliveredPullRequestDeps): () => void {
   return onRunTerminal(async (run: Run) => {
      await linkDeliveredPullRequest(deps, run).catch((error: unknown) => {
         // Best effort: the run has ended and its pull request exists; the
         // webhook, where it arrives, still links it.
         deps.log?.warn('could not link a delivered pull request', {
            runId: run.id,
            error: error instanceof Error ? error.message : String(error),
         });
      });
   });
}
