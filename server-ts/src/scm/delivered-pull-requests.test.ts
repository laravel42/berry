import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Sql } from '../db/pool.ts';
import { GitHubEvents, type GitHubEventDeps } from './github-events.ts';
import { githubPullRequestRef, linkDeliveredPullRequest } from './delivered-pull-requests.ts';

/** What GitHub's REST API returns for a pull request (trimmed to what Berry reads). */
const restPull = {
   id: 3_001_234,
   number: 72,
   title: 'TEA-10: Public API: reviews read',
   html_url: 'https://github.com/laravel42/berry/pull/72',
   state: 'open',
   draft: false,
   merged: false,
   body: null,
   user: { login: 'berrycircle[bot]' },
   head: { ref: 'backend-engineer/tea-10-public-api-reviews-read', sha: 'ed3be0ac' },
   base: { ref: 'main', repo: { id: 99, full_name: 'laravel42/berry' } },
   updated_at: '2026-12-19T01:50:44Z',
};

function fakeDeps(enabled = true) {
   const calls: { upserted: unknown[]; linked: unknown[]; published: unknown[] } = { upserted: [], linked: [], published: [] };
   const deps: GitHubEventDeps = {
      workspaceForInstallation: async () => null,
      settings: { get: async () => ({ enabled, autoLinkPullRequests: false }) } as unknown as GitHubEventDeps['settings'],
      pullRequests: {
         upsertPullRequest: async (_workspaceId, pr) => {
            calls.upserted.push(pr);
            return { id: 'pr-row-1', stale: false };
         },
         linkIssues: async (_workspaceId, id, pr) => {
            calls.linked.push({ id, headRef: pr.headRef });
            return ['issue-10'];
         },
         closeLinkedIssues: async () => [],
         upsertCheck: async () => [],
         publishUpdated: async (_workspaceId, issues, id) => {
            calls.published.push({ issues, id });
         },
      },
      removeInstallation: async () => null,
      publishConnection: async () => undefined,
   };
   return { deps, calls };
}

describe('pull requests a run delivered', () => {
   test('a GitHub pull request URL is read; anything else is not', () => {
      assert.deepEqual(githubPullRequestRef('https://github.com/laravel42/berry/pull/72'), { owner: 'laravel42', name: 'berry', number: 72 });
      assert.deepEqual(githubPullRequestRef('https://github.com/a/b/pull/5/files'), { owner: 'a', name: 'b', number: 5 });
      assert.equal(githubPullRequestRef('https://gitlab.com/a/b/-/merge_requests/5'), null);
      assert.equal(githubPullRequestRef(null), null);
   });

   test('the REST object is recorded and linked as the webhook would record it', async () => {
      const { deps, calls } = fakeDeps();
      const result = await new GitHubEvents(deps).recordDelivered('ws-1', restPull);
      assert.equal(result.applied, true);
      const pr = calls.upserted[0] as { githubId: number; repoId: number; number: number; headRef: string; state: string; repoFullName: string };
      assert.deepEqual([pr.githubId, pr.repoId, pr.number, pr.headRef, pr.state, pr.repoFullName], [3_001_234, 99, 72, 'backend-engineer/tea-10-public-api-reviews-read', 'open', 'laravel42/berry']);
      assert.deepEqual(calls.linked, [{ id: 'pr-row-1', headRef: 'backend-engineer/tea-10-public-api-reviews-read' }]);
      assert.deepEqual(calls.published, [{ issues: ['issue-10'], id: 'pr-row-1' }]);
   });

   test('nothing is written while GitHub is switched off for the workspace', async () => {
      const { deps, calls } = fakeDeps(false);
      const result = await new GitHubEvents(deps).recordDelivered('ws-1', restPull);
      assert.equal(result.applied, false);
      assert.equal(calls.upserted.length, 0);
   });

   test('a run that delivered to a pull request has it fetched and recorded', async () => {
      const { deps, calls } = fakeDeps();
      const sql = (async () => [{ url: 'https://github.com/laravel42/berry/pull/72' }]) as unknown as Sql;
      const asked: unknown[] = [];
      const linked = await linkDeliveredPullRequest(
         {
            sql,
            github: async (_workspaceId, owner) => ({
               pullRequestObject: async (o: string, name: string, number: number) => {
                  asked.push([owner, o, name, number]);
                  return restPull;
               },
            }),
            events: new GitHubEvents(deps),
         },
         { id: 'run-1', workspaceId: 'ws-1', kind: 'agent', issueId: 'issue-10' }
      );
      assert.equal(linked, true);
      assert.deepEqual(asked, [['laravel42', 'laravel42', 'berry', 72]]);
      assert.equal(calls.upserted.length, 1);
   });

   test('a run with no pull request in its delivery asks GitHub for nothing', async () => {
      const { deps } = fakeDeps();
      const sql = (async () => []) as unknown as Sql;
      const linked = await linkDeliveredPullRequest(
         { sql, github: async () => assert.fail('GitHub was asked'), events: new GitHubEvents(deps) },
         { id: 'run-1', workspaceId: 'ws-1', kind: 'agent', issueId: 'issue-10' }
      );
      assert.equal(linked, false);
   });
});
