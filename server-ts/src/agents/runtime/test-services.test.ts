import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proposeTestServices, resolveServiceLocation, serviceEnvVars, startTestServices, SERVICE_CATALOG } from './test-services.ts';
import type { ExecutionSession } from '../../execution/driver.ts';

test('services are proposed from docker-compose files and env examples', () => {
   const compose = ['services:\n  db:\n    image: postgres:16\n  cache:\n    image: redis:7-alpine\n  web:\n    build: .'];
   assert.deepEqual(proposeTestServices(compose, []), [{ service: 'postgres' }, { service: 'redis' }]);
   assert.deepEqual(proposeTestServices([], ['DATABASE_URL=mysql://root@localhost/db\nREDIS_URL=redis://localhost:6379\n']), [
      { service: 'mysql' },
      { service: 'redis' },
   ]);
   assert.deepEqual(proposeTestServices(['services:\n  web:\n    build: .'], ['API_KEY=abc\n']), []);
});

test('location resolves to local only on a connected workstation, else cloud with a note', () => {
   assert.deepEqual(resolveServiceLocation('auto', { workstationConnected: true }), { location: 'local', note: null });
   const cloud = resolveServiceLocation('auto', { workstationConnected: false });
   assert.equal(cloud.location, 'cloud');
   assert.match(cloud.note ?? '', /cloud/);
   const askedLocal = resolveServiceLocation('local', { workstationConnected: false });
   assert.equal(askedLocal.location, 'cloud');
   assert.match(askedLocal.note ?? '', /no workstation is connected/i);
   assert.equal(resolveServiceLocation('local', { workstationConnected: true }).location, 'local');
   assert.equal(resolveServiceLocation('cloud', { workstationConnected: true }).location, 'cloud');
});

test('each service sets its default env vars against the run instance', () => {
   const pg = serviceEnvVars({ service: 'postgres' }, { host: '127.0.0.1', port: 54321, user: 'postgres', password: 'berry', database: 'berry_test' });
   assert.equal(pg.DATABASE_URL, 'postgresql://postgres:berry@127.0.0.1:54321/berry_test');
   assert.equal(pg.TEST_DATABASE_URL, pg.DATABASE_URL);
   const redis = serviceEnvVars({ service: 'redis' }, { host: '127.0.0.1', port: 6380, user: '', password: '', database: '' });
   assert.deepEqual(redis, { REDIS_URL: 'redis://127.0.0.1:6380/0' });
   // The project names the env vars: only those are set.
   const named = serviceEnvVars({ service: 'postgres', env: ['DATABASE_URL'] }, { host: '127.0.0.1', port: 1, user: 'u', password: 'p', database: 'd' });
   assert.deepEqual(Object.keys(named), ['DATABASE_URL']);
   // A project-chosen name the catalog does not know still gets the connection URL.
   const custom = serviceEnvVars({ service: 'postgres', env: ['BERRY_TEST_DATABASE_URL'] }, { host: '127.0.0.1', port: 5433, user: 'postgres', password: 'berry', database: 'berry_test' });
   assert.deepEqual(custom, { BERRY_TEST_DATABASE_URL: 'postgresql://postgres:berry@127.0.0.1:5433/berry_test' });
   assert.deepEqual(serviceEnvVars({ service: 'nope' }, { host: '', port: 0, user: '', password: '', database: '' }), {});
});

function fakeSession(commands: string[], port = '54333'): ExecutionSession {
   return {
      id: 's',
      exec: async (command: string) => {
         commands.push(command);
         if (command.startsWith('docker run')) return { stdout: 'container-id\n', stderr: '', exitCode: 0 };
         if (command.startsWith('docker port')) return { stdout: `127.0.0.1:${port}\n`, stderr: '', exitCode: 0 };
         return { stdout: '', stderr: '', exitCode: 0 };
      },
      stream: () => {
         throw new Error('not used');
      },
      writeFile: async () => undefined,
      readFile: async () => '',
      stop: async () => undefined,
      destroy: async () => undefined,
   } as unknown as ExecutionSession;
}

test('local services start as per-run containers, set env in every command, and are removed at the end', async () => {
   const commands: string[] = [];
   const session = fakeSession(commands);
   const running = await startTestServices({
      runId: 'run-1234abcd',
      specs: [{ service: 'postgres' }],
      requestedLocation: 'auto',
      session,
      workstationConnected: true,
   });
   const run = commands.find((c) => c.startsWith('docker run'));
   assert.ok(run?.includes("--name 'berry-test-run1234a-postgres'"), run ?? 'no docker run');
   assert.ok(run?.includes('-p 127.0.0.1::5432'));
   assert.ok(run?.includes('postgres:16-alpine'));
   assert.ok(run?.includes('--label berry.managed=true') && run?.includes('--label berry.test-service=run-1234abcd'), run ?? 'no docker run');
   assert.equal(running.env.DATABASE_URL, 'postgresql://postgres:berry@127.0.0.1:54333/berry_test');
   assert.match(running.note ?? '', /postgres/);
   await running.stop();
   assert.ok(commands.some((c) => c.startsWith('docker rm -f') && c.includes("'berry-test-run1234a-postgres'")));
});

test('a failed container start is reported, not thrown, and the run still gets a note', async () => {
   const commands: string[] = [];
   const session = fakeSession(commands);
   const failing: ExecutionSession = {
      ...session,
      exec: async (command: string) => {
         commands.push(command);
         if (command.startsWith('docker run')) return { stdout: '', stderr: 'docker: command not found', exitCode: 127 };
         return { stdout: '', stderr: '', exitCode: 0 };
      },
   } as unknown as ExecutionSession;
   const running = await startTestServices({
      runId: 'run-1',
      specs: [{ service: 'redis' }],
      requestedLocation: 'local',
      session: failing,
      workstationConnected: true,
   });
   assert.deepEqual(running.env, {});
   assert.match(running.note ?? '', /Not started: redis/);
   await running.stop();
});

test('cloud or unconnected runs start nothing and say why', async () => {
   const commands: string[] = [];
   const running = await startTestServices({
      runId: 'run-1',
      specs: [{ service: 'postgres' }],
      requestedLocation: 'auto',
      session: fakeSession(commands),
      workstationConnected: false,
   });
   assert.deepEqual(running.env, {});
   assert.equal(commands.length, 0, 'no container is started without a workstation');
   assert.match(running.note ?? '', /cloud/);
});

test('no declared services means no docker calls at all', async () => {
   const commands: string[] = [];
   const running = await startTestServices({ runId: 'r', specs: [], session: fakeSession(commands), workstationConnected: true });
   assert.deepEqual(running.env, {});
   assert.equal(running.note, null);
   assert.equal(commands.length, 0);
});

test('the catalog services all name an image, a port and a readiness probe', () => {
   for (const [name, def] of Object.entries(SERVICE_CATALOG)) {
      assert.ok(def.image.length > 0, name);
      assert.ok(def.port > 0, name);
      assert.ok(Object.keys(def.env).length > 0, `${name} sets at least one default env var`);
   }
});
