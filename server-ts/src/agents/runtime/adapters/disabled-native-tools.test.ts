/**
 * Every registered agent-process adapter declares the native built-in tools it
 * switches off and the Berry tool that replaces each, or this test fails. The
 * declaration is a required part of the adapter contract (types.ts), so a new
 * adapter cannot be added without it: the typecheck fails first, and this test
 * fails on the registry scan if a source file slips past it.
 */
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeAgentAdapter } from './claude.ts';
import { CodexAgentAdapter } from './codex.ts';
import { CursorAgentAdapter } from './cursor.ts';
import { GeminiAgentAdapter } from './gemini.ts';
import { GrokAgentAdapter } from './grok.ts';
import { KimiAgentAdapter } from './kimi.ts';
import { KiroAgentAdapter } from './kiro.ts';
import { MistralAgentAdapter } from './mistral.ts';
import { QoderAgentAdapter } from './qoder.ts';
import type { AgentProcessAdapter } from './types.ts';

const SRC = fileURLToPath(new URL('../../../', import.meta.url));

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

function code(text: string): string {
   return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const registry: AgentProcessAdapter[] = [
   new KiroAgentAdapter({ principalIsolation: 'workstation' }),
   new ClaudeAgentAdapter({ principalIsolation: 'workstation' }),
   new CodexAgentAdapter({ principalIsolation: 'workstation' }),
   new CursorAgentAdapter({ principalIsolation: 'workstation' }),
   new KimiAgentAdapter({ principalIsolation: 'workstation' }),
   new GeminiAgentAdapter({ principalIsolation: 'workstation' }),
   new GrokAgentAdapter({ principalIsolation: 'workstation' }),
   new QoderAgentAdapter({ principalIsolation: 'workstation' }),
   new MistralAgentAdapter({ principalIsolation: 'workstation' }),
];

describe('disabled native tools declaration on every adapter', async () => {
   test('every registered adapter declares its disabled built-ins and replacements', () => {
      assert.ok(registry.length >= 9, `found ${registry.length} adapters`);
      for (const adapter of registry) {
         const declared = adapter.disabledNativeTools;
         assert.ok(Array.isArray(declared) && declared.length > 0, `${adapter.identity.id} declares no disabledNativeTools`);
         for (const tool of declared) {
            assert.ok(tool.native.trim() !== '', `${adapter.identity.id}: a declaration has no native tool name`);
            assert.ok(tool.replaces.trim() !== '', `${adapter.identity.id}: ${tool.native} names no Berry replacement`);
            assert.ok(tool.removal === 'removed' || tool.removal === 'refused', `${adapter.identity.id}: ${tool.native} has an unknown removal`);
         }
      }
   });

   test('every adapter source declares disabledNativeTools, so a new adapter cannot skip it', async () => {
      const files = await sources(SRC);
      const adapters = await Promise.all(
         files.map(async (file) => ({ file: relative(SRC, file), text: code(await readFile(file, 'utf8')) }))
      );
      const declared = adapters.filter(({ text }) => /kind:\s*'agent_process'\s+as\s+const/.test(text));
      assert.ok(declared.length >= 9, `found ${declared.map((entry) => entry.file).join(', ')}`);
      for (const { file, text } of declared) {
         assert.match(text, /\breadonly\s+disabledNativeTools\b/, `${file} does not declare disabledNativeTools`);
      }
   });
});
