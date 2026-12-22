// Recognises commands that run a test suite, so the run can refuse them while
// Berry itself runs the repository's checks at the end of the turn.

const SEGMENT_SPLIT = /&&|\|\||[;|\n]/;

// Leading tokens that wrap a command without changing what it runs.
const WRAPPERS = new Set(['timeout', 'nice', 'time', 'nohup', 'env', 'xvfb-run']);
const RUN_WRAPPERS = new Set(['uv', 'poetry', 'pipenv', 'hatch', 'rye', 'pdm']);
const EXEC_WRAPPERS = new Set(['pnpm', 'yarn']);

// Binaries that are test runners outright.
const TEST_BINARIES = new Set([
   'vitest', 'jest', 'mocha', 'ava', 'tap', 'jasmine', 'karma',
   'pytest', 'py.test', 'nose2', 'tox', 'nox',
   'rspec', 'phpunit', 'pest', 'ctest',
]);

// Package managers whose test subcommand runs the suite.
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** Split a shell line into words, keeping quoted spans together. */
function words(segment: string): string[] {
   return segment.match(/[^\s"']+|"[^"]*"|'[^']*'/g) ?? [];
}

/** The command at the head of a segment, after wrappers and assignments. */
function head(segment: string): { bin: string; args: string[] } | null {
   const tokens = words(segment);
   let i = 0;
   const isEnvAssignment = (token: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
   while (i < tokens.length) {
      const token = tokens[i];
      if (token === undefined) break;
      if (isEnvAssignment(token)) { i += 1; if (token.endsWith('=') && i < tokens.length) i += 1; continue; }
      if (token === 'cd' && i + 1 < tokens.length) { i += 2; continue; }
      if (WRAPPERS.has(token)) {
         i += 1;
         // timeout/nice take options and a value before the command; env takes
         // more assignments; xvfb-run takes options.
         while (i < tokens.length) { const w = tokens[i]; if (w === undefined) break; if (w.startsWith('-') || /^\d+$/.test(w) || isEnvAssignment(w)) i += 1; else break; }
         continue;
      }
      if (token === 'npx' || token === 'bunx' || token === 'pnpx') { i += 1; continue; }
      const next = tokens[i + 1];
      if (RUN_WRAPPERS.has(token) && next === 'run') { i += 2; continue; }
      if (token === 'bundle' && next === 'exec') { i += 2; continue; }
      if (EXEC_WRAPPERS.has(token) && (next === 'exec' || next === 'dlx')) { i += 2; continue; }
      const bin = token.replace(/^.*\//, '');
      return { bin, args: tokens.slice(i + 1).map((a) => a.replace(/^["']|["']$/g, '')) };
   }
   return null;
}

function runsTests(bin: string, args: string[]): boolean {
   if (TEST_BINARIES.has(bin)) return true;
   if (PACKAGE_MANAGERS.has(bin)) {
      const first = args[0] ?? '';
      if (first === 'test' || first === 't' || first.startsWith('test:')) return true;
      if (first === 'run' && (args[1] ?? '').startsWith('test')) return true;
      return false;
   }
   if (bin === 'node' || bin === 'nodejs' || bin === 'tsx') {
      return args.some((a) => a === '--test' || a.startsWith('--test='));
   }
   if (bin === 'deno') return args[0] === 'test' || args.some((a) => a === '--test' || a.startsWith('--test='));
   if (bin === 'python' || bin === 'python3') {
      for (let i = 0; i < args.length - 1; i += 1) {
         if (args[i] === '-m' && (args[i + 1] === 'pytest' || args[i + 1] === 'unittest')) return true;
      }
      return false;
   }
   if (bin === 'php') return args[0] === 'artisan' && args[1] === 'test';
   if (bin === 'mvn' || bin === 'gradle' || bin === 'gradlew') return ['test', 'check', 'verify'].includes(args[0] ?? '');
   if (bin === 'go' || bin === 'dotnet' || bin === 'mix' || bin === 'swift' || bin === 'flutter' || bin === 'dart' || bin === 'zig' || bin === 'sbt') {
      return args[0] === 'test';
   }
   if (bin === 'cargo') return args[0] === 'test' || args[0] === 'nextest';
   if (bin === 'playwright') return args[0] === 'test';
   if (bin === 'cypress') return args[0] === 'run';
   if (bin === 'rake') return args[0] === 'test' || args[0] === 'spec';
   if (bin === 'make') return ['test', 'tests', 'check'].includes(args[0] ?? '');
   return false;
}

/**
 * Whether a shell command runs a test suite. Splits on '&&', '||', ';', '|' and
 * newlines, skips leading env assignments and wrapper commands, and matches
 * the head command against the known test runners.
 */
export function isTestCommand(command: string): boolean {
   return command.split(SEGMENT_SPLIT).some((segment) => {
      const h = head(segment);
      return h !== null && runsTests(h.bin, h.args);
   });
}
