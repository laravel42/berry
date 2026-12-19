/**
 * Every agent CLI adapter, present or future, reaches Berry's tools the same
 * way, or this test fails. An adapter is found by what it declares
 * (`kind: 'agent_process' as const`), wherever it lives, so a new provider cannot be
 * added without it.
 *
 * Why: on 2026-12-18 Mistral Vibe and Grok wrote their own bridge command
 * line, repeated the interpreter in it, and every run started without Berry's
 * tools; Vibe even reported success. The shared path (`startBerryTools` in
 * kiro-mcp.ts) checks the bridge before the CLI starts, watches that the CLI
 * lists the tools, and refuses a run whose CLI never did.
 */
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../../', import.meta.url));
const HOST_MODULE = join('agents', 'runtime', 'adapters', 'kiro-mcp.ts');

async function sources(directory: string): Promise<string[]> {
   const entries = await readdir(directory, { withFileTypes: true });
   const files = await Promise.all(
      entries.map((entry) => {
         const path = join(directory, entry.name);
         if (entry.isDirectory()) return sources(path);
         return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
      })
   );
   return files.flat();
}

/** The code without comments, so a mention in a comment neither passes nor fails a rule. */
function code(text: string): string {
   return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('Berry tools contract for agent CLI adapters', async () => {
   const files = await sources(SRC);
   const read = await Promise.all(files.map(async (file) => ({ file: relative(SRC, file), text: code(await readFile(file, 'utf8')) })));
   // An adapter's identity says `kind: 'agent_process' as const`; the interface in
   // types.ts names the kind without `as const`.
   const adapters = read.filter(({ text }) => /kind:\s*'agent_process'\s+as\s+const/.test(text));

   test('finds the agent CLI adapters', () => {
      // Guards the scan itself: a refactor that hides the adapters from it
      // must not turn every rule below into a pass.
      assert.ok(adapters.length >= 8, `found ${adapters.map((entry) => entry.file).join(', ')}`);
   });

   for (const { file, text } of adapters) {
      test(`${file} starts Berry's tools through startBerryTools and checks the CLI reached them`, () => {
         assert.match(text, /\bstartBerryTools\(/, 'start the host with startBerryTools, which checks the bridge before the CLI runs');
         assert.match(text, /\.superviseConnection\(/, 'watch that the running CLI lists the tools');
         assert.match(text, /\.assertToolsReached\(\)/, 'refuse a run whose CLI never listed the tools');
         assert.match(text, /\bhost\.launch\b/, "write host.launch into the CLI's MCP config");
         assert.match(text, /heartbeat:/, 'beat while a tool runs, so a long build is not taken for a dead run');
         assert.doesNotMatch(text, /\bnew BerryMcpHost\(/, 'do not build the host by hand');
         assert.doesNotMatch(text, /--experimental-strip-types/, 'do not build the bridge command line by hand');
      });
   }

   test('only the host module builds a tool host or a bridge command line', () => {
      const offenders = read
         .filter(({ file }) => file !== HOST_MODULE)
         .filter(({ text }) => /\bnew BerryMcpHost\(/.test(text) || /\bbridgeLaunch\(/.test(text))
         .map(({ file }) => file);
      assert.deepEqual(offenders, []);
   });
});
