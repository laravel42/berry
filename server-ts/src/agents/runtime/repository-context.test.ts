import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StateStore, type ToolContext } from '@strands-agents/sdk';
import { LocalSession } from './container/local-session.ts';
import { WORKDIR_KEY } from './command-tool.ts';
import { definesName, outline, ranges, repositoryContext } from './repository-context.ts';
import { repositoryTools } from './repository-tools.ts';

/**
 * One call for what an agent read in forty. A real checkout, so git grep,
 * the ignore rules and the byte budget are what a run gets.
 */

const BIG = Array.from({ length: 400 }, (_, index) => `const filler${index} = ${index}; // padding to make the file long`).join('\n');

async function checkout(t: { after: (fn: () => Promise<void>) => void }) {
   const root = await mkdtemp(join(tmpdir(), 'berry-context-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   const repo = join(root, 'repo');
   await mkdir(join(repo, 'src'), { recursive: true });
   await mkdir(join(repo, 'node_modules', 'dep'), { recursive: true });
   await writeFile(join(repo, '.gitignore'), 'dist/\n');
   await writeFile(join(repo, 'src', 'small.ts'), "export const answer = 42;\nexport function checksNote() {\n   return 'note';\n}\n");
   await writeFile(
      join(repo, 'src', 'big.ts'),
      `import { checksNote } from './small.ts';\n${BIG}\nexport function repairMessage(round: number): string {\n   return checksNote() + round;\n}\n${BIG}\n`
   );
   await writeFile(join(repo, 'node_modules', 'dep', 'index.js'), 'function checksNote() {}\n');
   await mkdir(join(repo, 'dist'));
   await writeFile(join(repo, 'dist', 'out.js'), 'function checksNote() {}\n');
   const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
   git('init', '-q');
   git('add', 'src/small.ts', '.gitignore');
   git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
   // big.ts stays untracked: a file the agent just wrote is found too.
   return { session: new LocalSession({ id: 'context', root }), directory: 'repo' };
}

test('a small file comes whole, a long one as an outline and the code around what was asked', async (t) => {
   const { session, directory } = await checkout(t);
   const result = await repositoryContext(session, directory, { paths: ['src/small.ts', 'src/big.ts'], symbols: ['repairMessage'] });
   const small = result.files.find((file) => file.path === 'src/small.ts')!;
   assert.match(small.content ?? '', /export function checksNote/);
   const big = result.files.find((file) => file.path === 'src/big.ts')!;
   assert.equal(big.content, undefined);
   assert.ok(big.outline!.some((entry) => /export function repairMessage/.test(entry.text)));
   assert.equal(big.excerpts!.length, 1);
   assert.match(big.excerpts![0]!.content, /return checksNote\(\) \+ round/);
   const [symbol] = result.symbols;
   assert.equal(symbol!.hits[0]!.definition, true);
   assert.equal(symbol!.hits[0]!.path, 'src/big.ts');
});

test('a name is found where the repository keeps it, never in dependencies or ignored output, and its definition comes first', async (t) => {
   const { session, directory } = await checkout(t);
   const result = await repositoryContext(session, directory, { symbols: ['checksNote'] });
   const paths = new Set(result.symbols[0]!.hits.map((hit) => hit.path));
   assert.deepEqual([...paths].sort(), ['src/big.ts', 'src/small.ts']);
   assert.equal(result.symbols[0]!.hits[0]!.path, 'src/small.ts');
   assert.equal(result.symbols[0]!.hits[0]!.definition, true);
   // The file it is defined in is opened at the definition, though not asked for.
   const opened = result.files.find((file) => file.path === 'src/small.ts')!;
   assert.match(opened.excerpts![0]!.content, /export function checksNote/);
});

test('a pattern is searched, and a bad one is reported rather than thrown', async (t) => {
   const { session, directory } = await checkout(t);
   const found = await repositoryContext(session, directory, { query: 'answer = [0-9]+' });
   assert.deepEqual(found.matches!.hits.map((hit) => `${hit.path}:${hit.line}`), ['src/small.ts:1']);
   const bad = await repositoryContext(session, directory, { query: 'test(' });
   assert.equal(bad.matches!.hits.length, 0);
   assert.ok(bad.matches!.error);
});

test('the answer keeps to its budget, keeping outlines and naming what did not fit', async (t) => {
   const { session, directory } = await checkout(t);
   const result = await repositoryContext(session, directory, { paths: ['src/big.ts', 'src/small.ts'], symbols: ['repairMessage'] }, 1500);
   assert.ok(Buffer.byteLength(JSON.stringify(result)) < 3000);
   assert.ok(result.omitted.length > 0);
   assert.ok(result.omitted.some((line) => line.startsWith('src/')));
});

test('paths outside the checkout and missing files are said so', async (t) => {
   const { session, directory } = await checkout(t);
   const result = await repositoryContext(session, directory, { paths: ['../etc/passwd', '/etc/passwd', 'src/none.ts'] });
   assert.equal(result.omitted.filter((line) => line.includes('outside the repository')).length, 2);
   assert.deepEqual(result.files, [{ path: 'src/none.ts', found: false }]);
});

test('the tool needs a checkout and something to look for', async (t) => {
   const { session, directory } = await checkout(t);
   const tool = repositoryTools(async () => session).find((candidate) => candidate.name === 'repository_context')!;
   const invoke = (args: object, workdir?: string) => {
      const appState = new StateStore(workdir ? { [WORKDIR_KEY]: join(session.root, workdir) } : {});
      return (tool as unknown as { invoke: (a: object, c?: unknown) => Promise<Record<string, unknown>> }).invoke.call(
         tool, args, { agent: { appState } } as unknown as ToolContext
      );
   };
   assert.match(String((await invoke({ symbols: ['x'] })).error), /no repository checkout/);
   assert.match(String((await invoke({}, directory)).error), /Give paths, symbols or a query/);
   const answered = await invoke({ symbols: ['answer'] }, directory);
   assert.equal((answered.symbols as Array<{ hits: unknown[] }>)[0]!.hits.length, 1);
});

test('an outline lists declarations, not calls or control flow', () => {
   const lines = [
      'import x from "y";',
      'export interface Scope {',
      'export async function run(a: string): Promise<void> {',
      '   if (a) {',
      '   async handle(input: string): Promise<void> {',
      '   return run(a);',
      "test('a case', () => {",
   ];
   assert.deepEqual(outline('a.ts', lines).map((entry) => entry.line), [2, 3, 5, 7]);
   assert.deepEqual(outline('a.py', ['class A:', '    def go(self):', '    x = 1']).map((entry) => entry.line), [1, 2]);
   assert.deepEqual(outline('a.bin', ['class A']), []);
});

test('ranges around nearby lines merge into one', () => {
   assert.deepEqual(ranges([10, 30, 200], 500), [[7, 70], [197, 240]]);
   assert.deepEqual(ranges([2], 5), [[1, 5]]);
});

test('a declaration of the name is a definition; a call, an import or a test title is a use', () => {
   for (const line of [
      'export function checksNote(commands: readonly string[], enforced: boolean): string {',
      'export const MAX_REPAIR_ROUNDS = 2;',
      'export interface CommandToolScope {',
      'async handle(input: string): Promise<void> {',
      'def checks_note(self):',
      'pub fn checks_note() -> String {',
   ]) {
      const name = /checks_note/.test(line) ? 'checks_note' : (/(checksNote|MAX_REPAIR_ROUNDS|CommandToolScope|handle)/.exec(line)![1]!);
      assert.equal(definesName(name, line), true, line);
   }
   for (const [name, line] of [
      ['checksNote', 'const prompt = envelope.task.prompt + checksNote(checks, repairs);'],
      ['repairMessage', 'const repair = repairMessage(report.results, round);'],
      ['checksNote', "import { checksNote } from './handler.ts';"],
      ['checksNote', "test('checksNote tells a CLI not to run tests', () => {"],
      ['CommandToolScope', 'export function runCommandTool(scope: CommandToolScope): Tool {'],
   ] as const) {
      assert.equal(definesName(name, line), false, line);
   }
});
