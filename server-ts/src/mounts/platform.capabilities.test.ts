import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createApp } from '../http/app.ts';
import { Registry } from '../http/registry.ts';
import { platformMounts, type Capabilities } from './platform.ts';

/**
 * `/api/v1/config`, which is how the browser decides whether to offer sign-in.
 *
 * `githubSignIn` cannot be a fact about how the process started: the App it
 * needs is created from the browser while the server runs. So it is asked, and
 * the answer changes the moment the App does.
 */

const base: Capabilities = {
   agentExecution: false,
   metrics: true,
   realtime: true,
   storage: false,
   valkey: false,
   planner: false,
   githubSignIn: false,
};

function capabilitiesOf(capabilities: Capabilities) {
   const registry = new Registry();
   registry.registerAll(
      platformMounts({ database: async () => undefined, capabilities, version: 'test' })
   );
   const app = createApp(registry);
   return async () => {
      const body = (await (await app.request('/api/v1/config')).json()) as {
         capabilities: Record<string, boolean>;
      };
      return body.capabilities;
   };
}

test('a boolean capability is reported as it always was', async () => {
   const read = capabilitiesOf({ ...base, storage: true, githubSignIn: true });

   assert.deepEqual(await read(), {
      agentExecution: false,
      metrics: true,
      realtime: true,
      storage: true,
      valkey: false,
      planner: false,
      githubSignIn: true,
      modelGateway: false,
      voiceAgents: false,
      passwordlessLogin: false,
      emailRegistration: false,
      magicLink: false,
      passwordReset: false,
      twoFactor: false,
      aiProviders: false,
   });
});

test('passwordlessLogin reports the development email sign-in', async () => {
   assert.equal(
      (await capabilitiesOf({ ...base, passwordlessLogin: true })()).passwordlessLogin,
      true
   );
});

test('modelGateway says whether models are called through a gateway with tiers', async () => {
   assert.equal((await capabilitiesOf({ ...base, modelGateway: true })()).modelGateway, true);
});

test('voiceAgents is true only when this process can mint a LiveKit token', async () => {
   assert.equal((await capabilitiesOf({ ...base, voiceAgents: true })()).voiceAgents, true);
});

test('aiProviders is asked for the request that reads it', async () => {
   const asked: string[] = [];
   const read = capabilitiesOf({
      ...base,
      aiProviders: async (request) => {
         asked.push(new URL(request.url).search);
         return true;
      },
   });
   assert.equal((await read()).aiProviders, true);
   assert.deepEqual(asked, ['']);
});

test('signInOrigin is the browser origin GitHub sign-in must start on', async () => {
   const registry = new Registry();
   registry.registerAll(
      platformMounts({
         database: async () => undefined,
         capabilities: base,
         version: 'test',
         signInOrigin: 'http://localhost:3000',
      })
   );
   const body = (await (await createApp(registry).request('/api/v1/config')).json()) as {
      signInOrigin: string | null;
   };
   assert.equal(body.signInOrigin, 'http://localhost:3000');
});

test('githubSignIn is answered at the time of asking, and flips with the App', async () => {
   let signIn = false;
   const read = capabilitiesOf({ ...base, githubSignIn: async () => signIn });

   assert.equal((await read()).githubSignIn, false);
   // The App has just been created from the browser; no restart happened.
   signIn = true;
   assert.equal((await read()).githubSignIn, true);
   // And removed again.
   signIn = false;
   assert.equal((await read()).githubSignIn, false);
});
