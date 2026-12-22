import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTestCommand } from './test-commands.ts';

const POSITIVE: string[] = [
   'vitest run', 'jest', 'mocha tests/', 'ava', 'tap', 'jasmine', 'karma start',
   'pytest', 'py.test tests', 'nose2', 'tox', 'nox',
   'rspec', 'phpunit', 'pest', 'ctest',
   'npm test', 'npm t', 'npm run test:unit', 'npm test -- --watch',
   'pnpm test', 'yarn test', 'bun test', 'bun run test',
   'node --test', 'node --test src/a.test.ts', 'tsx --test',
   'python -m pytest', 'python3 -m unittest', 'php artisan test',
   'mvn test', 'mvn verify', 'gradle check', './gradlew test',
   'go test ./...', 'deno test', 'dotnet test', 'mix test', 'swift test',
   'flutter test', 'dart test', 'zig test', 'sbt test',
   'cargo test', 'cargo nextest', 'playwright test', 'cypress run',
   'rake test', 'rake spec', 'make test', 'make tests', 'make check',
   'cd server-ts && bun test',
   'FOO=1 BAR="two words" npm test',
   'timeout 600 vitest run', 'timeout -k 5 600 npm test', 'nice -n 5 make test',
   'time pytest', 'nohup npm test', 'env CI=1 jest', 'xvfb-run -a cypress run',
   'npx vitest run', 'bunx jest', 'pnpx playwright test',
   'uv run pytest', 'poetry run tox', 'pipenv run nose2', 'hatch run pytest',
   'rye run pytest', 'pdm run pytest',
   'bundle exec rspec', 'pnpm exec vitest', 'yarn dlx jest', 'pnpm dlx vitest',
   'bun test && npm run build', 'npm run build || pytest',
   'npm run lint; jest', 'cat x | grep y; cargo test', 'make check\necho done',
];

const NEGATIVE: string[] = [
   'npm run build', 'npm run lint', 'npm install', 'npm ci',
   'npx tsc --noEmit', 'node script.js', 'node --watch script.js',
   'grep -rn test src', 'cat x.test.ts', 'ls test/', 'ls tests',
   'echo "run the tests"', 'git commit -m "add tests"',
   'bun run build', 'make build', 'make install', 'cargo build', 'go build ./...',
   'mvn package', 'python script.py', 'python -m http.server',
   'cd server-ts && npm run lint', 'FOO=1 npm run build', 'timeout 600 npm run build',
   '',
];

test('isTestCommand matches every command that runs tests', () => {
   for (const command of POSITIVE) {
      assert.equal(isTestCommand(command), true, 'expected test command: ' + command);
   }
});

test('isTestCommand leaves builds, lints and reads alone', () => {
   for (const command of NEGATIVE) {
      assert.equal(isTestCommand(command), false, 'expected not a test command: ' + command);
   }
});
