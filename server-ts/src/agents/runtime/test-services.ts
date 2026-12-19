import { shellQuote } from '../checkout.ts';
import type { ExecutionSession } from '../../execution/driver.ts';

/**
 * The backing services a run's tests may need, one empty instance per run.
 *
 * A project declares the services its tests need (`projects.test_services`)
 * and where they run (`projects.test_services_location`): "local" on the
 * machine the run executes on — offered only when runs execute on a
 * connected workstation — or "cloud". Berry starts an empty instance per
 * run, sets the env variables the project names (the service's defaults
 * otherwise) in every command, and removes the instance when the run ends.
 */

/** One declared service: its kind, and the env var names beyond the defaults. */
export interface TestServiceSpec {
   service: string;
   env?: string[] | undefined;
}

export type ServiceLocation = 'local' | 'cloud' | 'auto';

interface ServiceDef {
   image: string;
   /** The container's own port the host port maps to. */
   port: number;
   /** The image's own credential and database env vars, when it takes them. */
   passwordEnv?: string;
   databaseEnv?: string;
   /** Credentials and database, fixed and empty: the instance is per run. */
   password: string;
   user?: string;
   database?: string;
   /** The env var names set by default, and what each is set to. */
   env: Record<string, (connection: ServiceConnection) => string>;
   /** Runs inside the container until it answers; empty when there is none. */
   ready?: string[];
}

export interface ServiceConnection {
   host: string;
   port: number;
   user: string;
   password: string;
   database: string;
}

/** The allowlist of backing stores, their images and their default env vars. */
export const SERVICE_CATALOG: Record<string, ServiceDef> = {
   postgres: {
      image: 'postgres:16-alpine',
      port: 5432,
      passwordEnv: 'POSTGRES_PASSWORD',
      databaseEnv: 'POSTGRES_DB',
      user: 'postgres',
      password: 'berry',
      database: 'berry_test',
      env: {
         DATABASE_URL: (c) => `postgresql://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
         TEST_DATABASE_URL: (c) => `postgresql://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
      },
      ready: ['pg_isready', '-U', 'postgres'],
   },
   mysql: {
      image: 'mysql:8.4',
      port: 3306,
      passwordEnv: 'MYSQL_ROOT_PASSWORD',
      databaseEnv: 'MYSQL_DATABASE',
      user: 'root',
      password: 'berry',
      database: 'berry_test',
      env: {
         DATABASE_URL: (c) => `mysql://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
         TEST_DATABASE_URL: (c) => `mysql://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
      },
      ready: ['mysqladmin', 'ping', '-h', '127.0.0.1', '-uroot', `-pberry`],
   },
   redis: {
      image: 'redis:7-alpine',
      port: 6379,
      user: '',
      password: '',
      database: '',
      env: { REDIS_URL: (c) => `redis://${c.host}:${c.port}/0` },
      ready: ['redis-cli', 'ping'],
   },
   mongodb: {
      image: 'mongo:7',
      port: 27017,
      user: '',
      password: '',
      database: 'berry_test',
      env: { DATABASE_URL: (c) => `mongodb://${c.host}:${c.port}/${c.database}` },
      ready: ['mongosh', '--quiet', '--eval', 'db.runCommand({ ping: 1 })'],
   },
};

/** The service names as they appear in docker-compose files and env examples. */
const ALIASES: Record<string, string> = {
   postgres: 'postgres', postgresql: 'postgres', pg: 'postgres',
   mysql: 'mysql', mariadb: 'mysql',
   redis: 'redis', valkey: 'redis',
   mongodb: 'mongodb', mongo: 'mongodb',
};

/**
 * The services a repository's own files ask for: docker-compose files by
 * service name or image, then env examples by the URL scheme in
 * DATABASE_URL and friends. The project confirms the proposal; nothing here
 * starts anything.
 */
export function proposeTestServices(composeTexts: readonly string[], envExampleTexts: readonly string[] = []): TestServiceSpec[] {
   const found = new Set<string>();
   for (const text of composeTexts) {
      for (const match of text.matchAll(/image:\s*['"]?([^\s'"]+)/g)) {
         const image = match[1]!.split(':')[0]!.split('/').pop()!;
         const known = ALIASES[image.toLowerCase()];
         if (known) found.add(known);
      }
      for (const match of text.matchAll(/^\s{2,8}([a-z0-9_-]+):\s*(?:#.*)?$/gm)) {
         const known = ALIASES[match[1]!.toLowerCase()];
         if (known) found.add(known);
      }
   }
   for (const text of envExampleTexts) {
      for (const match of text.matchAll(/(?:DATABASE|TEST_DATABASE|REDIS|MONGO)_URL\S*\s*=\s*['"]?([a-z]+):\/\//gi)) {
         const scheme = match[1]!.toLowerCase();
         const known = ALIASES[scheme];
         if (known) found.add(known);
      }
   }
   return [...found].sort().map((service) => ({ service }));
}

/**
 * Where the run's services run. "local" needs a connected workstation —
 * the browser never starts anything, and the cloud runtime (AgentCore) has
 * no workstation — so there it is "cloud". "cloud" needs a hosted instance
 * per run, which this deployment does not provision: the caller reports
 * that honestly rather than pretending.
 */
export function resolveServiceLocation(
   requested: ServiceLocation | null | undefined,
   capabilities: { workstationConnected: boolean }
): { location: 'local' | 'cloud'; note: string | null } {
   const asked = requested ?? 'auto';
   if (asked === 'local' && !capabilities.workstationConnected) {
      return { location: 'cloud', note: 'Local test services were requested, but no workstation is connected and this run executes on the cloud runtime; local is unavailable there.' };
   }
   if (asked === 'cloud') {
      return { location: 'cloud', note: 'Cloud test services need a hosted instance per run, which this Berry deployment does not provision. Point the project env at your hosted service instead.' };
   }
   return capabilities.workstationConnected
      ? { location: 'local', note: null }
      : { location: 'cloud', note: 'No workstation is connected, so the run\'s services would run on the cloud runtime; this deployment provisions local services only.' };
}

/** The env vars one service sets in every command of the run. */
export function serviceEnvVars(spec: TestServiceSpec, connection: ServiceConnection): Record<string, string> {
   const def = SERVICE_CATALOG[spec.service];
   if (!def) return {};
   const named = spec.env && spec.env.length > 0 ? spec.env : Object.keys(def.env);
   // A name the project chose that the catalog does not know (e.g.
   // BERRY_TEST_DATABASE_URL) gets the service's connection URL, like its
   // default twin.
   const primary = Object.values(def.env)[0]!;
   const env: Record<string, string> = {};
   for (const name of named) {
      env[name] = (def.env[name] ?? primary)(connection);
   }
   return env;
}

/** Removes test-service containers a dead runtime process left behind. Once per process: concurrent runs each own their labels, so this only runs before any of them starts. */
let swept = false;
export async function sweepOrphanedTestServices(session: ExecutionSession): Promise<void> {
   if (swept) return;
   swept = true;
   const list = await session.exec('docker ps -aq --filter label=berry.managed=true', { timeoutMs: 15_000 }).catch(() => null);
   if (!list || list.exitCode !== 0) return;
   const ids = list.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
   if (ids.length > 0) await session.exec(`docker rm -f ${ids.map(shellQuote).join(' ')} >/dev/null 2>&1 || true`, { timeoutMs: 30_000 }).catch(() => undefined);
}

export interface RunningServices {
   /** Merged into every command's environment. */
   env: Record<string, string>;
   /** What the run log and the agent's first message are told. */
   note: string | null;
   /** Removes every instance this run started. */
   stop: () => Promise<void>;
}

/**
 * Starts the run's test services, when the project declared any and the
 * runtime can run them locally. Failures are reported in the note, never
 * thrown: a missing test database is the agent's to work around, not a reason
 * to fail the run before it starts.
 */
export async function startTestServices(options: {
   runId: string;
   specs: readonly TestServiceSpec[];
   requestedLocation?: ServiceLocation | null;
   session: ExecutionSession;
   /** True on a connected workstation, where local services may run. */
   workstationConnected: boolean;
}): Promise<RunningServices> {
   const empty: RunningServices = { env: {}, note: null, stop: async () => {} };
   const known = options.specs.filter((spec) => SERVICE_CATALOG[spec.service]);
   if (known.length === 0) return empty;
   const { location, note } = resolveServiceLocation(options.requestedLocation, { workstationConnected: options.workstationConnected });
   if (location !== 'local') {
      return { ...empty, note: note ?? 'The run\'s test services were not started.' };
   }
   const prefix = `berry-test-${options.runId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
   const env: Record<string, string> = {};
   const containers: string[] = [];
   const failures: string[] = [];
   for (const spec of known) {
      const def = SERVICE_CATALOG[spec.service]!;
      const name = `${prefix}-${spec.service}`;
      const run = await options.session.exec(
         `docker run -d --rm --name ${shellQuote(name)} ` +
            `--label berry.managed=true --label berry.test-service=${options.runId} ` +
            (def.passwordEnv ? `-e ${shellQuote(`${def.passwordEnv}=${def.password}`)} ` : '') +
            (def.databaseEnv && def.database ? `-e ${shellQuote(`${def.databaseEnv}=${def.database}`)} ` : '') +
            `-p 127.0.0.1::${def.port} ${shellQuote(def.image)}`,
         { timeoutMs: 120_000 }
      );
      if (run.exitCode !== 0) {
         failures.push(`${spec.service}: ${run.stderr.trim().split('\n').pop() ?? 'docker run failed'}`);
         continue;
      }
      containers.push(name);
      const port = await options.session.exec(`docker port ${shellQuote(name)} ${def.port}`, { timeoutMs: 15_000 });
      const mapped = /127\.0\.0\.1:(\d+)/.exec(port.stdout)?.[1] ?? /:(\d+)/.exec(port.stdout)?.[1];
      if (!mapped) {
         failures.push(`${spec.service}: no host port was published`);
         continue;
      }
      const connection: ServiceConnection = { host: '127.0.0.1', port: Number(mapped), user: def.user ?? '', password: def.password, database: def.database ?? '' };
      Object.assign(env, serviceEnvVars(spec, connection));
      if (def.ready) {
         // Wait until the service answers, so the first test command does not
         // race the database's own startup.
         const wait = await options.session.exec(
            `docker exec ${shellQuote(name)} sh -c 'i=0; while [ $i -lt 30 ]; do ${def.ready.map(shellQuote).join(' ')} >/dev/null 2>&1 && exit 0; sleep 1; i=$((i+1)); done; exit 1'`,
            { timeoutMs: 45_000 }
         );
         if (wait.exitCode !== 0) failures.push(`${spec.service}: did not become ready in time`);
      }
   }
   const stop = async () => {
      if (containers.length > 0) await options.session.exec(`docker rm -f ${containers.map(shellQuote).join(' ')} >/dev/null 2>&1 || true`, { timeoutMs: 30_000 }).catch(() => undefined);
   };
   const started = Object.keys(env).length > 0;
   return {
      env,
      note:
         (started ? `Test services for this run: ${known.filter((s) => !failures.some((f) => f.startsWith(`${s.service}:`))).map((s) => s.service).join(', ')} (local, 127.0.0.1). ` : '') +
         (failures.length > 0 ? `Not started: ${failures.join('; ')}. ` : '') +
         (note ?? ''),
      stop,
   };
}
