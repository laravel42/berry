import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTestCommand } from './test-commands.ts';

/**
 * Which commands run tests, so run_command can refuse them while Berry runs
 * the checks itself. A miss costs a slow run; a false hit blocks real work, so
 * the negatives matter as much as the positives.
 */

test('the usual ways of running tests are recognised', () => {
   for (const command of [
      'npm test',
      'npm t',
      'npm run test',
      'bun run test:server',
      'pnpm test -- --watch=false',
      'yarn test:unit',
      'node --test --experimental-strip-types src/runs/learning.test.ts',
      'cd server-ts && node --test src/a.test.ts',
      'FOO=1 npx vitest run',
      'timeout 600 npx jest',
      'uv run pytest -q',
      'python -m pytest tests/',
      'python3 -m unittest discover',
      'go test ./...',
      'cargo test',
      'cargo nextest run',
      'make check',
      'php artisan test',
      './gradlew test',
      'mvn verify',
      'bundle exec rspec',
      'npx playwright test',
      'npm run build && npm test',
      'npm test 2>&1 | tail -50',
   ]) {
      assert.equal(isTestCommand(command), true, command);
   }
});

test('builds, typechecks, scripts and searches are not tests', () => {
   for (const command of [
      'npm run build',
      'npx tsc --noEmit -p .',
      'node script.js',
      'grep -rn test src',
      'cat src/runs/learning.test.ts',
      'ls test/',
      'npm install',
      'git log --oneline',
      'npm run lint',
      'mkdir -p test && touch test/a.ts',
   ]) {
      assert.equal(isTestCommand(command), false, command);
   }
});
