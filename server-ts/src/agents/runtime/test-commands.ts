/**
 * Whether a shell command runs tests.
 *
 * When Berry runs a repository's checks at the end of the agent's turn, the
 * agent does not run tests itself: a run used to test the same tree several
 * times over (TEA-17 sat for minutes on its own test command before the
 * checks would have run the same thing). Any language, any runner: the
 * command is cut at `&&`, `||`, `;`, `|` and new lines, and each part is
 * matched after the wrappers that only launch something else (`npx`,
 * `uv run`, `bundle exec`, `timeout 60`, `FOO=bar`).
 *
 * Narrow on purpose: a build, a type check, a lint or a single script is
 * not a test run, and refusing one of those would stop real work.
 */

/** Package managers whose `test` script, or `run test…` script, is a test run. */
const SCRIPT_RUNNERS = /^(npm|pnpm|yarn|bun)$/;

/** Programs that only run tests, whatever their arguments. */
const TEST_PROGRAMS = new Set([
   'vitest', 'jest', 'mocha', 'ava', 'tap', 'jasmine', 'karma', 'pytest', 'py.test', 'nose2', 'tox', 'nox',
   'rspec', 'phpunit', 'pest', 'ctest', 'nextest',
]);

/** `<tool> <subcommand>` pairs that run tests. */
const TEST_SUBCOMMANDS: ReadonlyArray<readonly [RegExp, RegExp]> = [
   [/^(go|deno|dotnet|mix|swift|flutter|dart|zig|sbt)$/, /^test$/],
   [/^cargo$/, /^(test|nextest)$/],
   [/^bun$/, /^test$/],
   [/^playwright$/, /^test$/],
   [/^cypress$/, /^run$/],
   [/^rake$/, /^(test|spec)(:|$)/],
   [/^(make|gmake)$/, /^(test|tests|check)$/],
];

function words(segment: string): string[] {
   return segment.trim().split(/\s+/).filter((word) => word !== '');
}

/** Wrappers that run the command after their own options: `timeout 60 …`, `nice -n 5 …`. */
const WRAPPERS = new Set(['timeout', 'nice', 'time', 'nohup', 'env', 'xvfb-run']);

/** `<tool> <verb> …` that runs what follows: `uv run`, `bundle exec`, `pnpm exec`. */
const VERB_LAUNCHERS: ReadonlyArray<readonly [RegExp, RegExp]> = [
   [/^(uv|poetry|pipenv|hatch|rye|pdm)$/, /^run$/],
   [/^bundle$/, /^exec$/],
   [/^(pnpm|yarn)$/, /^(exec|dlx)$/],
];

/** The words after env assignments and launchers, so `FOO=1 npx vitest` reads as `vitest`. */
function program(segment: string): string[] {
   let rest = words(segment);
   for (let guard = 0; guard < 8 && rest.length > 0; guard += 1) {
      const head = rest[0] ?? '';
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
         rest = rest.slice(1);
      } else if (WRAPPERS.has(head)) {
         rest = rest.slice(1);
         while (rest[0] !== undefined && /^(-|\d)/.test(rest[0])) rest = rest.slice(1);
      } else if (/^(npx|bunx|pnpx)$/.test(head)) {
         rest = rest.slice(1);
         while (rest[0] !== undefined && rest[0].startsWith('-')) rest = rest.slice(1);
      } else if (VERB_LAUNCHERS.some(([tool, verb]) => tool.test(head) && verb.test(rest[1] ?? ''))) {
         rest = rest.slice(2);
      } else {
         break;
      }
   }
   return rest;
}

function segmentRunsTests(segment: string): boolean {
   const argv = program(segment);
   const head = (argv[0] ?? '').replace(/^.*\//, '');
   if (head === '') return false;
   if (TEST_PROGRAMS.has(head)) return true;
   if (SCRIPT_RUNNERS.test(head)) {
      const script = argv[1] === 'run' || argv[1] === 'run-script' ? argv[2] : argv[1];
      if (script !== undefined && /^(test|t)(:|$)/.test(script)) return true;
   }
   if ((head === 'node' || head === 'tsx') && argv.some((word) => word === '--test' || word.startsWith('--test='))) return true;
   if (/^python[0-9.]*$/.test(head) && argv[1] === '-m' && /^(pytest|unittest)$/.test(argv[2] ?? '')) return true;
   if (head === 'php' && argv[1] === 'artisan' && argv[2] === 'test') return true;
   if (/^(mvn|mvnw|gradle|gradlew)$/.test(head) && argv.slice(1).some((word) => /^(test|check|verify|[\w:-]*:test)$/.test(word))) return true;
   const subcommand = argv[1] ?? '';
   return TEST_SUBCOMMANDS.some(([tool, sub]) => tool.test(head) && sub.test(subcommand));
}

export function isTestCommand(command: string): boolean {
   return command.split(/&&|\|\||[;|\n]/).some(segmentRunsTests);
}
