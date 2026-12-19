import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';
import { closeDatabase, openDatabase, type Sql } from '../db/pool.ts';
import { nullRunMemory } from '../agentcore/memory.ts';
import { GitHubClient, GitHubError } from '../integrations/github.ts';
import { enqueueTask } from '../runs/queue.ts';
import { chatWorkspaceNote, dependencyHandoffs, dependencyNote, EnvelopeBuilder, loadTask, mergeFixPlacement } from './envelope-builder.ts';
import { runtimeSessionIdFor } from './session-id.ts';
import { CLAUDE_CLI_LOGIN } from './envelope.ts';
import { cleanupFixture, createIssue, seedFixture, type Fixture } from './test-fixture.ts';
import { buildTranscript } from './transcript.ts';
import { adoptProjectRepositoryForIssue } from '../core/issue-repository.ts';

const url = process.env.BERRY_TEST_DATABASE_URL;

test('a chat is told the workspace is visible and the message is not the board', () => {
   const note = chatWorkspaceNote({
      tasks: [{ identifier: 'ABC-1', title: 'Incoming brief', status: 'todo', assigneeName: null, project: null }],
      milestones: [],
      projects: [],
      truncated: false,
   });
   assert.match(note, /ABC-1 \(todo\): Incoming brief/);
   assert.match(note, /Answer from that snapshot/);
   assert.match(note, /Do not list the workspace before answering/);
   assert.match(note, /To create a project, call create_project/);
   assert.match(note, /Write markdown \(headings, lists, tables\)/);
   assert.match(note, /Do not emit HTML/);
   assert.doesNotMatch(note, /before answering what work is incoming/);
});

test('a task that waits on others is told their unmerged work is not in its checkout', () => {
   const note = dependencyNote([
      { identifier: 'BER-134', title: 'Login screen', status: 'in_progress', direction: 'depends_on' },
      { identifier: 'BER-140', title: 'Release notes', status: 'todo', direction: 'blocks' },
   ]);
   assert.ok(note);
   assert.match(note, /- BER-134 \(in_progress\): Login screen/);
   assert.doesNotMatch(note, /BER-140/);
   assert.match(note, /do not wait or poll/);
   // A missing input is reported as blocked, not handed to summarize as if the work were done.
   assert.match(note, /call report_blocked/);
   assert.doesNotMatch(note, /set_status blocked/);
   assert.match(note, /the exact file, interface or decision that is missing, and where you looked/);
   assert.match(note, /Berry starts this task again once that task is done/);
   assert.match(note, /say which of those tasks' work you used and where you found it/);
   assert.doesNotMatch(note, /summarize/);
   assert.match(note, /This run has no checkout of the repository\./);
   assert.equal(dependencyNote([{ identifier: 'BER-140', title: 'x', status: 'todo', direction: 'blocks' }]), null);
});

test('the dependency note describes the checkout this run actually holds', () => {
   const deps = [{ identifier: 'BER-134', title: 'Login screen', status: 'done', direction: 'depends_on' as const }];
   assert.match(
      dependencyNote(deps, { from: 'default', baseBranch: 'main' }) ?? '',
      /Your checkout holds the default branch, main, as it was when this run started\./
   );
   const branch = dependencyNote(deps, { from: 'task_branch', branch: 'ada/ber-150-qa', baseBranch: 'main' }) ?? '';
   assert.match(branch, /Your checkout holds this task's branch, ada\/ber-150-qa, as it was when this run started/);
   assert.match(branch, /nothing newer/);
   assert.doesNotMatch(branch, /default branch as it is now/);
   assert.match(
      dependencyNote(deps, { from: 'merge', branch: 'ada/ber-150-qa', baseBranch: 'main' }) ?? '',
      /holds main as it was when this run started, with this task's branch, ada\/ber-150-qa, to be merged into it/
   );
});

test("the handoffs of a task's dependencies are listed with where each is kept", () => {
   const text = dependencyHandoffs([
      { identifier: 'BER-134', title: 'Login screen', body: 'HANDOFF.md\n\nThe form is in src/Login.tsx.' },
   ]);
   assert.match(text ?? '', /BER-134 \(Login screen\), \.handoffs\/BER-134 - login-screen:/);
   assert.match(text ?? '', /src\/Login\.tsx/);
   assert.equal(dependencyHandoffs([]), null);
   const long = dependencyHandoffs([{ identifier: 'BER-1', title: 'x', body: 'a'.repeat(5000) }]) ?? '';
   assert.ok(long.length < 2700);
   assert.match(long, /\[…\]$/);
});

test('a merge fix runs on the tier below its agent\'s, on the same runtime, when that tier has a model', () => {
   const placements = {
      berry_max: ['codex/gpt-max', 'claude/opus'],
      berry_xhigh: ['claude/sonnet', 'codex/gpt-high'],
      berry_high: [],
   };
   assert.deepEqual(mergeFixPlacement(placements, 'claude', 'opus', 'berry_max'), { model: 'sonnet', tier: 'berry_xhigh' });
   // A model a person chose, not the tier's, is kept.
   assert.equal(mergeFixPlacement(placements, 'claude', 'haiku', 'berry_max'), null);
   // Nothing on this runtime below: the agent's own tier stays.
   assert.equal(mergeFixPlacement(placements, 'claude', 'sonnet', 'berry_xhigh'), null);
   // BerryLow has nothing below it.
   assert.equal(mergeFixPlacement({ berry_low: ['claude/haiku'] }, 'claude', 'haiku', 'berry_low'), null);
});

describe('envelope builder', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, () => {
   let sql: Sql;
   let fixture: Fixture | null = null;
   let builder: EnvelopeBuilder;

   before(async () => {
      sql = openDatabase({ url: url! });
      fixture = await seedFixture(sql, 'envelope', { aiRuntime: false });
      // Every run is admitted on a provider the workspace connected.
      await sql`
         INSERT INTO ai_runtime_connections (id, workspace_id, user_id, runtime_key, auth_method, status)
         VALUES (${randomUUID()}, ${fixture.workspaceId}, ${fixture.userId}, 'claude', 'workstation', 'connected')`;
      // A completion takes its runtime from the agent's tier, so the tiers place it.
      await sql`
         INSERT INTO workspace_tier_models (workspace_id, berry_max, berry_xhigh, berry_high, berry_mid, berry_low)
         VALUES (${fixture.workspaceId}, ARRAY['claude/default'], ARRAY['claude/default'], ARRAY['claude/default'],
                 ARRAY['claude/default'], ARRAY['claude/default'])
         ON CONFLICT (workspace_id) DO NOTHING`;
      builder = new EnvelopeBuilder({
         sql, publicUrl: 'https://berry.test', defaultModel: 'default-model', memory: nullRunMemory(), sealer: null,
         github: (token) => new GitHubClient({ token }),
         runtimeCredential: async () => ({ type: 'oauth', token: CLAUDE_CLI_LOGIN, accountId: null, accountName: null }),
      });
   });
   afterEach(async () => {
      await sql`DELETE FROM runs WHERE workspace_id = ${fixture!.workspaceId}`;
   });
   after(async () => {
      if (fixture) await sql`DELETE FROM ai_runtime_connections WHERE workspace_id = ${fixture.workspaceId}`;
      await cleanupFixture(sql, fixture);
      await closeDatabase(sql);
   });

   async function finishedRun(issueId: string, prompt: string, output: string, agentId = fixture!.agentId): Promise<string> {
      const { runId } = await enqueueTask(sql, {
         workspaceId: fixture!.workspaceId, agentId, issueId, kind: 'agent', source: 'mention', prompt,
      });
      await sql`UPDATE runs SET status = 'succeeded', dispatch_state = 'succeeded', output = ${output},
                       completed_at = now() WHERE id = ${runId}`;
      await sql`UPDATE issues SET active_run_id = NULL WHERE id = ${issueId}`;
      return runId;
   }

   test('the transcript is this agent on this issue, oldest first, without the current run', async () => {
      const f = fixture!;
      const issueId = await createIssue(sql, f);
      await finishedRun(issueId, 'first ask', 'first answer');
      await finishedRun(issueId, 'second ask', 'second answer');
      await finishedRun(issueId, 'someone else', 'not mine', f.orchestratorId);
      const { runId } = await enqueueTask(sql, { workspaceId: f.workspaceId, agentId: f.agentId, issueId, kind: 'agent', source: 'mention', prompt: 'now' });
      const transcript = await buildTranscript(sql, { agentId: f.agentId, issueId, chatSessionId: null, excludeRunId: runId });
      assert.deepEqual(transcript.map((m) => m.text), ['first ask', 'first answer', 'second ask', 'second answer']);
   });

   test('the transcript keeps the newest messages within its budget', async () => {
      const f = fixture!;
      const issueId = await createIssue(sql, f);
      for (let i = 0; i < 5; i += 1) await finishedRun(issueId, `ask ${i}`, `answer ${i}`);
      const transcript = await buildTranscript(sql, { agentId: f.agentId, issueId, chatSessionId: null, excludeRunId: 'none', maxMessages: 4 });
      assert.deepEqual(transcript.map((m) => m.text), ['ask 3', 'answer 3', 'ask 4', 'answer 4']);
   });

   test('an issue task envelope is on the (agent, issue) session and carries the transcript and token', async () => {
      const f = fixture!;
      const issueId = await createIssue(sql, f, 'Envelope task');
      await finishedRun(issueId, 'earlier', 'did a thing');
      const { runId } = await enqueueTask(sql, { workspaceId: f.workspaceId, agentId: f.agentId, issueId, kind: 'agent', source: 'mention', prompt: 'continue' });
      const task = await loadTask(sql, runId);
      const { envelope, delivery } = await builder.build({ task, dispatch: null, token: 'berry_task_x' });
      // On a connected provider the session is also the connection's.
      assert.equal(envelope.sessionKey, `${f.agentId}:${issueId}:connection:${task.aiRuntimeConnectionId}`);
      assert.equal(envelope.runtimeSessionId, runtimeSessionIdFor(envelope.sessionKey));
      assert.equal(envelope.kind, 'agent');
      assert.equal(envelope.agent.model, envelope.runtime?.model);
      assert.equal(envelope.transcript.length, 2);
      assert.equal(envelope.berry.token, 'berry_task_x');
      assert.match(envelope.task.prompt, /Envelope task/);
      assert.equal(delivery, null, 'no git credential means no repository');
   });

   describe('a task with a repository', () => {
      const BRANCH_HEAD = 'b'.repeat(40);
      const MAIN_HEAD = 'c'.repeat(40);
      const FORK = 'a'.repeat(40);
      let projectId = '';

      before(async () => {
         const [project] = await sql`
            INSERT INTO projects (workspace_id, name, github_repo_full_name, github_repo_id, created_by)
            VALUES (${fixture!.workspaceId}, 'Gallery', 'berry/gallery', 42, ${fixture!.userId}) RETURNING id`;
         projectId = project!.id as string;
         await sql`UPDATE agents SET permissions = ${sql.array(['read_repository', 'create_branches', 'open_pull_requests'])} WHERE id = ${fixture!.agentId}`;
      });
      after(async () => {
         await sql`DELETE FROM issue_project_links WHERE project_id = ${projectId}`;
         await sql`DELETE FROM projects WHERE id = ${projectId}`;
      });

      /**
       * GitHub as three trees. `main` is what the default branch changed since
       * the fork; the task branch always rewrote the README and added a file.
       */
      function repositoryBuilder(main: Record<string, string>, options: { branchExists?: boolean; empty?: boolean; raced?: boolean } = {}) {
         const entry = (sha: string) => ({ sha, mode: '100644', type: 'blob', size: 10 });
         const fork = { 'server/README.md': 'readme-0', 'src/app.ts': 'app-0' };
         const trees: Record<string, Record<string, string>> = {
            [FORK]: fork,
            [BRANCH_HEAD]: { ...fork, 'server/README.md': 'readme-task', 'src/gallery.ts': 'gallery-task' },
            [MAIN_HEAD]: { ...fork, ...main },
         };
         const asked: string[] = [];
         const mintedFor: Array<string | null | undefined> = [];
         const written: Array<{ path: string; branch: string; sha: string | null }> = [];
         const seeded: string[] = [];
         // An empty repository has no main until something is committed to it.
         let mainExists = options.empty !== true;
         const client = {
            repository: async () => ({ defaultBranch: 'main', canPush: true }),
            branchHead: async (_owner: string, _name: string, branch: string) =>
               branch === 'main' ? (mainExists ? MAIN_HEAD : null) : options.branchExists === false ? null : BRANCH_HEAD,
            putFile: async (input: { path: string; branch: string; sha: string | null }) => {
               written.push({ path: input.path, branch: input.branch, sha: input.sha });
               return { commit: MAIN_HEAD, blob: 'readme-blob' };
            },
            seedEmptyBranch: async (input: { branch: string }) => {
               seeded.push(input.branch);
               mainExists = true;
               // Another run's first commit landed first.
               if (options.raced) throw new GitHubError('GitHub POST /git/refs failed: 422 Reference already exists', 422);
               return MAIN_HEAD;
            },
            mergeBase: async () => {
               asked.push('mergeBase');
               return { commit: FORK, behindBy: 1 };
            },
            treeEntries: async (_owner: string, _name: string, commit: string) =>
               new Map(Object.entries(trees[commit]!).map(([path, sha]) => [path, entry(sha)])),
         } as unknown as GitHubClient;
         return {
            asked,
            builder: new EnvelopeBuilder({
               sql, publicUrl: 'https://berry.test', defaultModel: 'default-model', memory: nullRunMemory(), sealer: null,
               gitCredential: async (_workspaceId: string, owner?: string | null) => {
                  mintedFor.push(owner);
                  return { username: 'x', password: 't', canPush: true };
               },
               github: () => client,
               runtimeCredential: async () => ({ type: 'oauth', token: CLAUDE_CLI_LOGIN, accountId: null, accountName: null }),
            }),
            mintedFor,
            written,
            seeded,
         };
      }

      async function queued(title: string) {
         const f = fixture!;
         const issueId = await createIssue(sql, f, title);
         await sql`INSERT INTO issue_project_links (workspace_id, issue_id, project_id, linked_by) VALUES (${f.workspaceId}, ${issueId}, ${projectId}, ${f.userId})`;
         await adoptProjectRepositoryForIssue(sql, issueId, null);
         const { runId } = await enqueueTask(sql, { workspaceId: f.workspaceId, agentId: f.agentId, issueId, kind: 'agent', source: 'mention', prompt: 'continue' });
         return loadTask(sql, runId);
      }

      const snapshotOf = async (runId: string) =>
         (await sql`SELECT base_commit, default_commit, expected_head, merge_parent, merge_base FROM run_repository_snapshots WHERE run_id = ${runId}`)[0]!;

      test('a branch that conflicts with the default branch gets a run built to merge it', async () => {
         const { builder: withRepository } = repositoryBuilder({ 'server/README.md': 'readme-other-task', 'src/app.ts': 'app-other-task' });
         const task = await queued('Conflicting task');
         const { envelope } = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
         // The workspace starts from the default branch head; the branch head
         // stays the commit the delivery builds on, and its first parent.
         assert.equal(envelope.repo?.snapshotCommit, MAIN_HEAD);
         assert.deepEqual(envelope.repo?.merge, { conflicts: ['server/README.md'] });
         const row = await snapshotOf(task.runId);
         assert.equal(row.base_commit, BRANCH_HEAD);
         assert.equal(row.expected_head, BRANCH_HEAD);
         assert.equal(row.merge_parent, MAIN_HEAD);
         assert.equal(row.merge_base, FORK);
         // The run is told, by name, what to reconcile and how.
         assert.match(envelope.task.prompt, /Merging main into this task/);
         assert.match(envelope.task.prompt, /- server\/README\.md/);
         assert.doesNotMatch(envelope.task.prompt, /- src\/app\.ts/, 'a file only the default branch changed is not the agent\'s to merge');
         assert.match(envelope.task.prompt, /the behaviour both sides intended survives/);
         // Built again for the same run, it is the same merge.
         const again = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
         assert.deepEqual(again.envelope.repo?.merge, { conflicts: ['server/README.md'] });
      });

      test('the credential is minted for the account that holds the repository', async () => {
         // A workspace with more than one GitHub account has one installation
         // per account, and a token from the wrong one answers 404 for the
         // repository, which then reads as "the repository does not exist".
         const { builder: withRepository, mintedFor } = repositoryBuilder({});
         const task = await queued('Owner named');
         await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
         assert.ok(mintedFor.length > 0, 'no credential was minted');
         assert.ok(mintedFor.every((owner) => owner === 'berry'), JSON.stringify(mintedFor));
      });

      test('an agent that may read but not branch gets a read-only checkout and the read-only contract', async () => {
         const f = fixture!;
         const { builder: withRepository } = repositoryBuilder({});
         const task = await queued('Read-only review');
         await sql`UPDATE agents SET permissions = ${sql.array(['read_repository'])} WHERE id = ${f.agentId}`;
         try {
            const { envelope, delivery } = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
            assert.equal(envelope.repo?.readOnly, true);
            assert.equal(delivery, null);
            // The repository contract is fixed policy: it ends the system prompt, not the task message.
            assert.match(envelope.agent.instructions, /checked out in your workspace to read, not to change/);
            assert.match(envelope.agent.instructions, /browse_repository/);
            assert.doesNotMatch(envelope.agent.instructions, /opens a pull request; you never push yourself/);
         } finally {
            await sql`UPDATE agents SET permissions = ${sql.array(['read_repository', 'create_branches', 'open_pull_requests'])} WHERE id = ${f.agentId}`;
         }
      });

      test('a branch that is only behind is an ordinary run on its own head', async () => {
         const { builder: withRepository } = repositoryBuilder({ 'src/app.ts': 'app-other-task' });
         const task = await queued('Behind, no conflict');
         const { envelope } = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
         assert.equal(envelope.repo?.snapshotCommit, BRANCH_HEAD);
         assert.equal(envelope.repo?.merge, undefined);
         assert.equal((await snapshotOf(task.runId)).merge_parent, null);
         assert.doesNotMatch(envelope.task.prompt, /Merging main/);
      });

      test('an empty repository gets a first commit on its default branch instead of failing every run', async () => {
         const { builder: withRepository, seeded, written } = repositoryBuilder({}, { empty: true, branchExists: false });
         const task = await queued('First task on an empty repository');
         const { envelope } = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
         assert.deepEqual(seeded, ['main']);
         assert.deepEqual(written, []);
         assert.equal(envelope.repo?.snapshotCommit, MAIN_HEAD);
      });

      test('two runs making the first commit at once both go ahead, from the one that landed', async () => {
         const { builder: withRepository } = repositoryBuilder({}, { empty: true, branchExists: false, raced: true });
         const task = await queued('Second run on an empty repository');
         const { envelope } = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
         assert.equal(envelope.repo?.snapshotCommit, MAIN_HEAD);
      });

      test('a read-only run on an empty repository goes ahead without a checkout, and writes nothing', async () => {
         const f = fixture!;
         const { builder: withRepository, written } = repositoryBuilder({}, { empty: true });
         const task = await queued('Read-only on empty');
         await sql`UPDATE agents SET permissions = ${sql.array(['read_repository'])} WHERE id = ${f.agentId}`;
         try {
            const { envelope, delivery } = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
            assert.equal(envelope.repo, null);
            assert.equal(delivery, null);
            assert.match(envelope.agent.instructions, /no commits yet/);
            assert.doesNotMatch(envelope.agent.instructions, /checked out in your workspace/);
            assert.deepEqual(written, []);
         } finally {
            await sql`UPDATE agents SET permissions = ${sql.array(['read_repository', 'create_branches', 'open_pull_requests'])} WHERE id = ${f.agentId}`;
         }
      });

      test('a task with no branch yet starts from the default branch and asks nothing about a merge', async () => {
         const { builder: withRepository, asked } = repositoryBuilder({}, { branchExists: false });
         const task = await queued('First run');
         const { envelope } = await withRepository.build({ task, dispatch: null, token: 'berry_task_x' });
         assert.equal(envelope.repo?.snapshotCommit, MAIN_HEAD);
         assert.equal(envelope.repo?.merge, undefined);
         assert.deepEqual(asked, []);
      });
   });

   test('two completion tasks never share a session', async () => {
      const f = fixture!;
      const one = await enqueueTask(sql, { workspaceId: f.workspaceId, agentId: f.orchestratorId, kind: 'completion', source: 'completion', prompt: 'a' });
      const two = await enqueueTask(sql, { workspaceId: f.workspaceId, agentId: f.orchestratorId, kind: 'completion', source: 'completion', prompt: 'b' });
      await sql`UPDATE runs SET completion_spec = ${sql.json({ purpose: 't', system: 's', jsonSchema: null, model: null } as never)}
                 WHERE id IN (${one.runId}, ${two.runId})`;
      const a = await builder.build({ task: await loadTask(sql, one.runId), dispatch: null, token: 't' });
      const b = await builder.build({ task: await loadTask(sql, two.runId), dispatch: null, token: 't' });
      assert.notEqual(a.envelope.runtimeSessionId, b.envelope.runtimeSessionId);
      assert.equal(a.envelope.completion?.system, 's');
      assert.deepEqual(a.envelope.transcript, []);
   });
});
