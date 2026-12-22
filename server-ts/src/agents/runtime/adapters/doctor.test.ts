import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DOCTOR_TOOL, runDoctor } from './doctor.ts';
import { RuntimeAdapterError, type AgentProcessAdapter, type AgentProcessRun, type RuntimeCredential } from './types.ts';

const credential: RuntimeCredential = { type: 'oauth', token: 'cli-login', accountId: null, accountName: null };

/** A CLI that does `behaviour` with the run it is given. */
function fakeCli(behaviour: (run: AgentProcessRun) => Promise<void>, available = true): AgentProcessAdapter {
   return {
      identity: {
         id: 'fake',
         name: 'Fake CLI',
         kind: 'agent_process',
         provider: 'Fake',
         billing: 'subscription',
         capabilities: { modelDiscovery: false, streaming: true, tools: true, sessions: false, cancellation: true, usage: false },
      },
      disabledNativeTools: [],
      checkAvailability: async () => ({
         available,
         version: '9.9.9',
         reason: available ? null : 'fake is not installed',
         protocolVersion: 1,
         principalIsolation: 'workstation',
      }),
      connectionStatus: async () => ({ status: 'connected', accountId: null, accountName: null, detail: null }),
      disconnect: async () => undefined,
      discoverModels: async () => [],
      start: async (run) => {
         await behaviour(run);
         return { text: 'DONE', sessionId: 's' };
      },
      resume: async () => ({ text: '', sessionId: 's' }),
      cancel: async () => undefined,
   };
}

async function callProbe(run: AgentProcessRun): Promise<void> {
   const probe = run.tools.find((entry) => entry.name === DOCTOR_TOOL);
   assert.ok(probe, 'the doctor gives the CLI its probe tool');
   const stream = probe.stream({ toolUse: { name: DOCTOR_TOOL, toolUseId: 't', input: {} } } as never);
   for (let next = await stream.next(); !next.done; next = await stream.next());
}

describe('runDoctor', () => {
   test('passes when the CLI called the Berry tool, and reports its version', async () => {
      assert.deepEqual(await runDoctor(fakeCli(callProbe), credential, null), { passed: true, message: null, version: '9.9.9' });
   });

   test('fails a CLI that answered without calling the tool', async () => {
      const result = await runDoctor(fakeCli(async () => undefined), credential, null);
      assert.equal(result.passed, false);
      assert.match(result.message ?? '', /did not call ping_berry/);
   });

   test('fails with the CLI’s own reason when its run fails', async () => {
      const broken = fakeCli(async () => {
         throw new RuntimeAdapterError('RUNTIME_PROTOCOL', 'Cannot load the config', false);
      });
      const result = await runDoctor(broken, credential, null);
      assert.deepEqual([result.passed, result.message], [false, 'Cannot load the config']);
   });

   test('fails a CLI that is not installed, without running it', async () => {
      let ran = false;
      const missing = fakeCli(async () => {
         ran = true;
      }, false);
      const result = await runDoctor(missing, credential, null);
      assert.deepEqual([result.passed, ran], [false, false]);
      assert.match(result.message ?? '', /not installed/);
   });
});
