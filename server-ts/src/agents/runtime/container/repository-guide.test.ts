import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_GUIDE_BYTES, repositoryGuide } from './repository-guide.ts';

async function checkout(files: Record<string, string>): Promise<string> {
   const directory = await mkdtemp(join(tmpdir(), 'berry-guide-'));
   for (const [path, text] of Object.entries(files)) {
      await mkdir(join(directory, path, '..'), { recursive: true });
      await writeFile(join(directory, path), text);
   }
   return directory;
}

test('the repository\'s AGENTS.md is given to a run whose runtime does not read it', async () => {
   const directory = await checkout({ 'AGENTS.md': 'Build with bun. Test with bun run test:server.' });
   try {
      const guide = await repositoryGuide(directory, null);
      assert.match(guide, /The repository's guide for agents \(AGENTS\.md\)/);
      assert.match(guide, /<repository_guide file="AGENTS\.md">\nBuild with bun\. Test with bun run test:server\.\n<\/repository_guide>/);
   } finally {
      await rm(directory, { recursive: true, force: true });
   }
});

test('a CLI that loads the guide itself is not given it twice; one that loads another file gets this one', async () => {
   const directory = await checkout({ 'AGENTS.md': 'agents guide', 'CLAUDE.md': 'claude guide' });
   try {
      // Codex and Vibe read AGENTS.md themselves.
      assert.equal(await repositoryGuide(directory, 'codex'), '');
      assert.equal(await repositoryGuide(directory, 'mistral'), '');
      // Claude Code reads CLAUDE.md itself, which is here.
      assert.equal(await repositoryGuide(directory, 'claude'), '');
   } finally {
      await rm(directory, { recursive: true, force: true });
   }
   const onlyAgents = await checkout({ 'AGENTS.md': 'agents guide' });
   try {
      // Claude Code would find no CLAUDE.md: it is given AGENTS.md.
      assert.match(await repositoryGuide(onlyAgents, 'claude'), /file="AGENTS\.md"/);
   } finally {
      await rm(onlyAgents, { recursive: true, force: true });
   }
});

test('Copilot instructions are the last resort, a long guide is cut with a pointer, and no guide adds nothing', async () => {
   const copilot = await checkout({ '.github/copilot-instructions.md': 'copilot guide' });
   const long = await checkout({ 'AGENTS.md': 'x'.repeat(MAX_GUIDE_BYTES + 500) });
   const none = await checkout({ 'README.md': 'not a guide' });
   try {
      assert.match(await repositoryGuide(copilot, null), /file="\.github\/copilot-instructions\.md"/);
      const cut = await repositoryGuide(long, null);
      assert.match(cut, /Only its start is here; read AGENTS\.md for the rest/);
      assert.ok(cut.length < MAX_GUIDE_BYTES + 500);
      assert.equal(await repositoryGuide(none, null), '');
   } finally {
      for (const directory of [copilot, long, none]) await rm(directory, { recursive: true, force: true });
   }
});
