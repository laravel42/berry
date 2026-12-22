import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { detectFindings, LESSONS, LESSON_MIN_HITS, lessonsForRepository, recordRunLearning, summarizeRunEvents, type RunEventRow } from './learning.ts';
import { refusedNativeLedgerNames } from '../agents/runtime/adapters/disabled-native-tools.ts';

const ev = (sequence: number, occurredAt: string, type: string, payload: unknown = {}): RunEventRow => ({
   sequence,
   occurred_at: occurredAt,
   type,
   payload,
});

let seq = 0;
/** A command that ran, as the ledger records it: started, then completed. */
function command(text: string, durationMs = 5, cwd = '/home/me/.berry/workstation/berry-1/repo-x'): RunEventRow[] {
   const id = `c${++seq}`;
   return [
      ev(++seq, '2026-12-19T04:00:00Z', 'run.command.started', { commandId: id, command: text, cwd }),
      ev(++seq, '2026-12-19T04:00:00Z', 'run.command.completed', { commandId: id, exitCode: 0, durationMs }),
   ];
}
const kinds = (events: RunEventRow[]) => detectFindings(events).map((finding) => finding.kind).sort();

test('summarizeRunEvents measures steps, commands, the worst silent gap, and hidden reasoning', () => {
   const events: RunEventRow[] = [
      ev(1, '2026-12-19T04:00:00Z', 'run.started'),
      ev(2, '2026-12-19T04:00:01Z', 'run.thinking', { chars: 500 }),
      ev(3, '2026-12-19T04:00:01Z', 'run.tool.started', { toolCallId: 't1', name: 'run_command' }),
      ev(4, '2026-12-19T04:00:01Z', 'run.command.started', { commandId: 'c1', command: 'bun install' }),
      ev(5, '2026-12-19T04:00:11Z', 'run.command.completed', { commandId: 'c1', exitCode: 0, durationMs: 10_000 }),
      ev(6, '2026-12-19T04:00:11Z', 'run.thinking', { chars: 200 }),
      // A four-minute silent stretch: the run's worst stall.
      ev(7, '2026-12-19T04:04:11Z', 'run.output.delta', { text: 'finally' }),
      ev(8, '2026-12-19T04:04:12Z', 'run.command.started', { commandId: 'c2', command: 'cat x' }),
      ev(9, '2026-12-19T04:04:12Z', 'run.command.completed', { commandId: 'c2', exitCode: 0, durationMs: 7 }),
   ];
   const summary = summarizeRunEvents(events);
   assert.equal(summary.events, 9);
   assert.equal(summary.steps, 1);
   assert.equal(summary.commands, 2);
   assert.equal(summary.commandMs, 10_007);
   assert.equal(summary.slowestCommandMs, 10_000);
   assert.equal(summary.maxGapSeconds, 240);
   assert.equal(summary.thinkingChars, 700);
});

test('summarizeRunEvents on an empty log is all zeros', () => {
   assert.deepEqual(summarizeRunEvents([]), { events: 0, steps: 0, commands: 0, commandMs: 0, slowestCommandMs: 0, maxGapSeconds: 0, thinkingChars: 0 });
});

test('a clean run shows no waste pattern', () => {
   assert.deepEqual(kinds([...command('git status'), ...command('node --test src/a.test.ts', 4_000), ...command("sed -n '1,80p' src/a.ts")]), []);
});

test('output piped through tail or head is found, with the command as evidence', () => {
   const findings = detectFindings(command('bun run typecheck 2>&1 | tail -20'));
   assert.equal(findings[0]?.kind, 'piped_output');
   assert.match(findings[0]?.evidence[0] ?? '', /tail -20/);
});

test('hunting for a database or for dependencies counts only when repeated', () => {
   assert.deepEqual(kinds(command('psql -h 127.0.0.1 -c "select 1"')), []);
   assert.deepEqual(kinds([...command('psql -h 127.0.0.1 -c "\\l"'), ...command('(echo > /dev/tcp/127.0.0.1/5432) && echo open')]), ['database_hunt']);
   assert.deepEqual(kinds([...command('ls node_modules/.bin'), ...command('find node_modules -maxdepth 2 -type l')]), ['dependency_hunt']);
});

test('a path outside the run\'s checkout is found; its own checkout and system folders are not', () => {
   assert.deepEqual(kinds(command('diff bun.lock /home/me/Code/app/bun.lock')), ['outside_workspace']);
   assert.deepEqual(kinds(command('cat /home/me/.berry/workstation/berry-1/repo-x/package.json')), []);
   assert.deepEqual(kinds(command('ls /tmp/x /usr/bin/node')), []);
});

test('re-reading a file, slow commands and repeated waits are found', () => {
   const rereads = [1, 2, 3, 4].flatMap(() => command("sed -n '1,100p' src/big.ts"));
   assert.deepEqual(kinds(rereads), ['repeated_reads']);
   assert.deepEqual(kinds(command('bun run test', 3 * 60_000)), ['slow_command']);
   const waits = [1, 2, 3].map((i) => ev(1000 + i, '2026-12-19T04:00:00Z', 'run.tool.started', { toolCallId: `w${i}`, name: 'wait_for_command' }));
   assert.deepEqual(kinds(waits), ['waited_command']);
});

const url = process.env.BERRY_TEST_DATABASE_URL;

test('a finished run is recorded once; a pattern two runs hit becomes a lesson for the repository', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, async (t) => {
   const { openDatabase, closeDatabase } = await import('../db/pool.ts');
   const { seedFixture, cleanupFixture, createIssue } = await import('../runtime/test-fixture.ts');
   const sql = openDatabase({ url: url! });
   const fixture = await seedFixture(sql, 'learning');
   t.after(async () => {
      await sql`DELETE FROM repository_lessons WHERE workspace_id = ${fixture.workspaceId}`;
      await sql`DELETE FROM run_insights WHERE workspace_id = ${fixture.workspaceId}`;
      await sql`DELETE FROM run_model_stats WHERE workspace_id = ${fixture.workspaceId}`;
      await sql`DELETE FROM run_repository_snapshots WHERE run_id IN (SELECT id FROM runs WHERE workspace_id = ${fixture.workspaceId})`;
      await cleanupFixture(sql, fixture);
      await closeDatabase(sql);
   });
   const repository = 'acme/app';
   const finishedRun = async (status: 'succeeded' | 'failed') => {
      const issueId = await createIssue(sql, fixture);
      const runId = randomUUID();
      await sql`
         INSERT INTO runs (id, workspace_id, issue_id, board_id, agent_id, kind, source, status, total_tokens,
                           ai_model_id, ai_runtime_key, started_at, completed_at, failure_code, failure_message, failure_retryable)
         VALUES (${runId}, ${fixture.workspaceId}, ${issueId}, ${fixture.boardId}, ${fixture.agentId}, 'agent', 'assignment', ${status}, 1000,
                 'mistral-5-0-flash', 'mistral', now() - interval '5 minutes', now(),
                 ${status === 'failed' ? 'X' : null}, ${status === 'failed' ? 'broke' : null}, ${status === 'failed' ? false : null})`;
      await sql`
         INSERT INTO run_repository_snapshots (run_id, repository, provider, branch, base_commit, default_commit, expected_head, read_only, merge_parent, merge_base)
         VALUES (${runId}, ${repository}, 'github', 'b', ${'a'.repeat(40)}, ${'a'.repeat(40)}, ${null}, false, ${null}, ${null})`;
      const events = [
         ['run.command.started', { commandId: 'c1', command: 'bun run typecheck | tail -5', cwd: '/w/repo' }],
         ['run.command.completed', { commandId: 'c1', exitCode: 0, durationMs: 1200 }],
      ] as const;
      for (const [index, [type, payload]] of events.entries()) {
         await sql`
            INSERT INTO run_events (id, run_id, board_id, issue_id, sequence, event_type, payload, public)
            VALUES (${randomUUID()}, ${runId}, ${fixture.boardId}, ${issueId}, ${index + 1}, ${type}, ${sql.json(payload as never)}, false)`;
      }
      return runId;
   };

   const first = await finishedRun('succeeded');
   await recordRunLearning(sql, first);
   // A repeated notification records nothing twice.
   await recordRunLearning(sql, first);
   const [insight] = await sql`SELECT status, commands, findings FROM run_insights WHERE run_id = ${first}`;
   assert.equal(insight?.status, 'succeeded');
   assert.equal(insight?.commands, 1);
   assert.deepEqual((insight?.findings as Array<{ kind: string }>).map((f) => f.kind), ['piped_output']);
   // Seen by one run: not yet a lesson a run is told.
   assert.deepEqual(await lessonsForRepository(sql, fixture.workspaceId, repository), []);

   await recordRunLearning(sql, await finishedRun('failed'));
   const [stats] = await sql`SELECT runs, succeeded, failed, total_tokens FROM run_model_stats WHERE workspace_id = ${fixture.workspaceId}`;
   assert.equal(stats?.runs, 2);
   assert.equal(stats?.succeeded, 1);
   assert.equal(stats?.failed, 1);
   assert.equal(Number(stats?.total_tokens), 2000);
   const lessons = await lessonsForRepository(sql, fixture.workspaceId, repository);
   assert.equal(lessons.length, 1);
   assert.match(lessons[0]!, /tail or head/);
   assert.equal(LESSON_MIN_HITS, 2);

   // A person dismisses it: kept, never sent.
   await sql`UPDATE repository_lessons SET dismissed_at = now() WHERE workspace_id = ${fixture.workspaceId}`;
   assert.deepEqual(await lessonsForRepository(sql, fixture.workspaceId, repository), []);
});

test('a refused call to a declared native tool is a finding with a lesson', () => {
   // Vibe reports its grouped built-ins to the ledger without the `tools.` prefix.
   const events: RunEventRow[] = [
      ev(++seq, '2026-12-19T04:00:00Z', 'run.tool.started', { toolCallId: 't9', name: 'file_system.bash' }),
      ev(++seq, '2026-12-19T04:00:01Z', 'run.tool.completed', { toolCallId: 't9', name: 'file_system.bash', status: 'failed' }),
      ev(++seq, '2026-12-19T04:00:02Z', 'run.tool.started', { toolCallId: 't10', name: 'process.start' }),
      ev(++seq, '2026-12-19T04:00:03Z', 'run.tool.completed', { toolCallId: 't10', name: 'process.start', status: 'failed' }),
   ];
   const refused = refusedNativeLedgerNames('mistral');
   const findings = detectFindings(events, refused);
   assert.deepEqual(findings.map((f) => f.kind), ['refused_native_tool']);
   assert.equal(findings[0]!.count, 2);
   // A failed Berry tool of the same bare name is not a refused native call.
   const berryFailure: RunEventRow[] = [
      ev(++seq, '2026-12-19T04:00:04Z', 'run.tool.started', { toolCallId: 't11', name: 'write_file' }),
      ev(++seq, '2026-12-19T04:00:05Z', 'run.tool.completed', { toolCallId: 't11', name: 'write_file', status: 'failed' }),
   ];
   assert.deepEqual(detectFindings(berryFailure, refused).map((f) => f.kind), []);
   assert.deepEqual(detectFindings(events).map((f) => f.kind), []);
   assert.match(LESSONS.refused_native_tool, /built-in tools/);
});

test('reading an installed tool is not wandering outside the workspace or hunting dependencies', () => {
   const site = '/home/me/.local/share/uv/tools/mistral-vibe/lib/python3.14/site-packages';
   // A task that inspects a CLI reads its install, under the home folder's tool paths.
   assert.deepEqual(kinds([...command(`sed -n '1,80p' ${site}/vibe/app_server/_runtime.py`), ...command(`ls ${site}/vibe/`), ...command(`ls ${site}/vibe/core`)]), []);
   // The person's own work is still outside the workspace.
   assert.deepEqual(kinds(command('cp -a /home/me/Code/app/node_modules node_modules')), ['outside_workspace']);
   // The checkout's own install folders are still dependency hunting when repeated.
   assert.deepEqual(kinds([...command('ls node_modules/.bin'), ...command('find ./node_modules -maxdepth 2 -type l')]), ['dependency_hunt']);
});
