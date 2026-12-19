import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { LifecycleEvent } from '../../../runtime/lifecycle.ts';
import { sampleEnvelope } from '../../../runtime/envelope.test.ts';
import { CONSECUTIVE_FAILURES, RunGuard, WINDOW } from './run-guard.ts';

function tool(id: string, name: string, succeeded: boolean): LifecycleEvent[] {
   return [
      { type: 'task.message', message: { kind: 'tool.started', toolCallId: id, name } },
      { type: 'task.message', message: { kind: 'tool.completed', toolCallId: id, succeeded } },
   ];
}

const done: LifecycleEvent = { type: 'task.completed', result: { text: 'Done.', truncated: false, delivery: null } };

describe('RunGuard', () => {
   test('a task run that completed no tool call does not succeed', () => {
      const guard = new RunGuard(sampleEnvelope());
      const sent = guard.observe(done);
      assert.equal(sent.type, 'task.failed');
      assert.equal(sent.type === 'task.failed' && sent.failure.code, 'RUN_NO_TOOL_USE');
   });

   test('one completed tool call is evidence enough', () => {
      const guard = new RunGuard(sampleEnvelope());
      for (const event of tool('t1', 'read_task', true)) guard.observe(event);
      assert.equal(guard.observe(done).type, 'task.completed');
   });

   test('a run without an issue may answer without tools', () => {
      const sample = sampleEnvelope();
      const guard = new RunGuard(sampleEnvelope({ task: { ...sample.task, issue: null } }));
      assert.equal(guard.observe(done).type, 'task.completed');
   });

   test('a run whose tool calls keep failing is stopped, naming the tools', () => {
      const guard = new RunGuard(sampleEnvelope());
      for (const event of tool('ok', 'read_task', true)) guard.observe(event);
      for (let i = 0; i < WINDOW; i += 1) {
         for (const event of tool(`f${i}`, i % 3 === 0 ? 'write_file' : 'bash', false)) guard.observe(event);
      }
      assert.equal(guard.signal.aborted, true);
      assert.equal(guard.verdict?.code, 'RUN_NO_PROGRESS');
      assert.match(guard.verdict?.message ?? '', /29 of its last 30 tool calls failed \(bash ×19, write_file ×10\)/);
      // What the stopped run reports for itself is replaced with the reason.
      const sent = guard.observe({ type: 'task.failed', failure: { code: 'RUNTIME_CANCELLED', message: 'stopped', retryable: false } });
      assert.equal(sent.type === 'task.failed' && sent.failure.code, 'RUN_NO_PROGRESS');
   });

   test('failures mixed with real progress do not stop a run', () => {
      const guard = new RunGuard(sampleEnvelope());
      for (let i = 0; i < 200; i += 1) {
         for (const event of tool(`t${i}`, 'run_command', i % 4 === 0)) guard.observe(event);
      }
      assert.equal(guard.signal.aborted, false);
   });

   test('a long run of failures stops even with an old success in the window', () => {
      const guard = new RunGuard(sampleEnvelope());
      for (let i = 0; i < CONSECUTIVE_FAILURES - 1; i += 1) {
         for (const event of tool(`f${i}`, 'bash', false)) guard.observe(event);
      }
      assert.equal(guard.signal.aborted, true, 'the window rule already caught it');
   });
});
