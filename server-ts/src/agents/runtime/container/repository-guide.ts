import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The repository's own guide for agents, given to the run before it starts.
 *
 * Most repositories that work with coding agents keep one: AGENTS.md,
 * CLAUDE.md, or a Copilot instructions file. It says how to build, test and
 * where things live, and a run that reads it first skips the steps it would
 * otherwise spend finding that out. Some CLIs load one of these files
 * themselves; for those the file they load is not repeated (it would cost the
 * same tokens twice on every step), and the next candidate is offered only if
 * the CLI's own file is absent.
 */

/** The guide files, most specific to agents first. */
export const GUIDE_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'] as const;

/** The guide file each runtime's CLI reads on its own from the working directory. */
export const NATIVE_GUIDE: Readonly<Record<string, readonly string[]>> = {
   claude: ['CLAUDE.md'],
   codex: ['AGENTS.md'],
   cursor: ['AGENTS.md'],
   // Vibe's built-in agents_md hook.
   mistral: ['AGENTS.md'],
};

/** At most this much of the guide goes into the prompt; the rest is read from the file. */
export const MAX_GUIDE_BYTES = 8 * 1024;

async function regularFile(path: string): Promise<string | null> {
   const info = await lstat(path).catch(() => null);
   if (!info?.isFile() || info.size > 1024 * 1024) return null;
   return readFile(path, 'utf8').catch(() => null);
}

/**
 * The prompt section for the checkout's guide, or '' when there is none or
 * the run's CLI already reads it.
 */
export async function repositoryGuide(directory: string, runtimeId: string | null | undefined): Promise<string> {
   const native = runtimeId ? NATIVE_GUIDE[runtimeId] ?? [] : [];
   for (const file of native) {
      // The CLI reads this one itself: nothing to add.
      if (await regularFile(join(directory, file))) return '';
   }
   for (const file of GUIDE_FILES) {
      if (native.includes(file)) continue;
      const text = (await regularFile(join(directory, file)))?.trim();
      if (!text) continue;
      const bytes = Buffer.byteLength(text, 'utf8');
      const kept = bytes > MAX_GUIDE_BYTES ? `${Buffer.from(text, 'utf8').subarray(0, MAX_GUIDE_BYTES).toString('utf8').replace(/�$/, '')}\n…` : text;
      return (
         `\n\nThe repository's guide for agents (${file}). Follow it: it says how this repository is built, tested and laid out.` +
         (bytes > MAX_GUIDE_BYTES ? ` Only its start is here; read ${file} for the rest when you need it.` : '') +
         `\n<repository_guide file="${file}">\n${kept}\n</repository_guide>\n`
      );
   }
   return '';
}
