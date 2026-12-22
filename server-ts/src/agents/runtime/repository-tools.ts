import { tool, type Tool, type ToolContext } from '@strands-agents/sdk';
import { z } from 'zod';
import { getBytes, FileTooLarge } from '../../execution/bytes.ts';
import { ExecutionUnavailable, type ExecutionSession } from '../../execution/driver.ts';
import { shellQuote } from '../checkout.ts';
import { WORKDIR_KEY } from './command-tool.ts';
import { truncateUtf8 } from './utf8.ts';
import { CONTEXT_BUDGET_BYTES, WHOLE_FILE_BYTES, repositoryContext } from './repository-context.ts';

/**
 * The checkout, read without a shell.
 *
 * Any agent that may read the repository gets it unpacked into its workspace
 * (`snapshot-repository.ts`), but until now only `run_command` could look at
 * it, and `run_command` is a level 3 tool. A Product Designer asked to review
 * an implementation was therefore handed a checkout it had no way to open,
 * and reported the repository as unreachable. These two tools are the
 * read-only way in: a listing and a file, both inside the checkout, neither
 * able to change it or to run anything.
 */

/** Entries a listing returns at most; a repository is bigger than a prompt. */
const MAX_ENTRIES = 400;

/** The largest file that can be read at all, a page at a time. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Bytes of a file one call returns. A 64 KB file read whole stayed in the
 * conversation for every step after it; a page is whole lines up to this, and
 * the result says where to go on from.
 */
// 12 KB, about 3k tokens: every page stays in the conversation and is resent
// on every later step, so a smaller page keeps a long run's steps short. A
// file read whole is better read by range (fromLine, toLine).
export const PAGE_BYTES = 12 * 1024;

/** Never listed: not source, and enough to swamp the listing on their own. */
const SKIPPED = ['.git', 'node_modules', '.next', 'dist', 'build', 'coverage', '.pnpm-store'];

const NO_CHECKOUT = 'This run has no repository checkout: the task is not linked to a project with a repository.';

/** A path under the checkout, or why it is not. */
function insideCheckout(path: string): string | null {
   const trimmed = path.trim().replace(/^\.\/+/, '');
   if (trimmed === '' || trimmed === '.') return '.';
   if (trimmed.startsWith('/') || trimmed.split('/').includes('..')) return null;
   return trimmed;
}

export function repositoryTools(session: () => Promise<ExecutionSession>): Tool[] {
   const workdir = (context?: ToolContext): string | null => {
      const value = context?.agent.appState.get(WORKDIR_KEY);
      return typeof value === 'string' ? value : null;
   };

   const browse = tool({
      name: 'browse_repository',
      description:
         "List files in this task's repository checkout, from a directory down to a depth. " +
         'Paths are relative to the repository root. Read-only: nothing here changes the repository.',
      inputSchema: z.object({
         path: z.string().optional().describe('Directory to list, relative to the repository root. Defaults to the root.'),
         depth: z.number().int().min(1).max(6).optional().describe('How many levels down to list. Defaults to 2.'),
      }),
      callback: async ({ path, depth }, context?: ToolContext) => {
         const directory = workdir(context);
         if (!directory) return { error: NO_CHECKOUT };
         const relative = insideCheckout(path ?? '.');
         if (relative === null) return { error: `${path} is outside the repository` };
         const prune = SKIPPED.map((name) => `-name ${shellQuote(name)}`).join(' -o ');
         // POSIX find only: `-printf` is GNU's, and the BSD find on a macOS
         // workstation rejects it while the pipe still exits 0, so every
         // listing came back empty there.
         const command =
            `test -d ${shellQuote(relative)} && find ${shellQuote(relative)} -mindepth 1 -maxdepth ${depth ?? 2} ` +
            `\\( ${prune} \\) -prune -o -type d -exec printf 'd %s\\n' {} + -o -type f -exec printf 'f %s\\n' {} + ` +
            `| sort -k2 | head -n ${MAX_ENTRIES + 1}`;
         const result = await (await session()).exec(command, { cwd: directory });
         if (result.exitCode !== 0) return { error: `${relative} is not a directory in the repository` };
         const lines = result.stdout.split('\n').filter((line) => line !== '');
         const entries = lines.slice(0, MAX_ENTRIES).map((line) => ({
            path: line.slice(2),
            type: line.startsWith('d') ? 'directory' : 'file',
         }));
         return { path: relative, entries, truncated: lines.length > MAX_ENTRIES };
      },
   });

   const read = tool({
      name: 'read_repository_file',
      description:
         "Read one file from this task's repository checkout, by its path from the repository root. " +
         `A call returns whole lines up to ${PAGE_BYTES / 1024} KB; a longer file returns nextFromLine, to pass as fromLine for the next part. ` +
         'Give fromLine and toLine to read just those lines, instead of a shell command. ' +
         'Read-only. For files saved on the task itself, use read_file.',
      inputSchema: z.object({
         path: z.string().describe('The file, relative to the repository root, e.g. src/app/page.tsx'),
         fromLine: z.number().int().min(1).optional().describe('The first line to return, from 1. Defaults to 1.'),
         // Agents asked for it before it existed: a range is what reading code wants.
         toLine: z.number().int().min(1).optional().describe('The last line to return. Defaults to as much as fits.'),
      }),
      callback: async ({ path, fromLine, toLine }, context?: ToolContext) => {
         const directory = workdir(context);
         if (!directory) return { path, found: false, error: NO_CHECKOUT };
         const relative = insideCheckout(path);
         if (relative === null || relative === '.') return { path, found: false, error: `${path} is not a file in the repository` };
         try {
            const bytes = await getBytes(await session(), relative, { maxBytes: MAX_FILE_BYTES, cwd: directory });
            if (!bytes) return { path: relative, found: false };
            return { path: relative, found: true, sizeBytes: bytes.byteLength, ...page(Buffer.from(bytes).toString('utf8'), fromLine ?? 1, toLine) };
         } catch (error) {
            if (error instanceof FileTooLarge) {
               return { path: relative, found: true, error: `the file is ${error.sizeBytes} bytes; only files up to ${MAX_FILE_BYTES} can be read` };
            }
            if (error instanceof ExecutionUnavailable) return { path: relative, found: false, error: error.message };
            throw error;
         }
      },
   });

   const context = tool({
      name: 'repository_context',
      description:
         "Get what you need from this task's repository checkout in one call, instead of grep and sed one piece at a time. " +
         `Give any of: paths (files to open: one up to ${WHOLE_FILE_BYTES / 1024} KB comes whole, a longer one as an outline of its declarations with line numbers), ` +
         'symbols (names: where each is declared and used, with the code around each declaration), ' +
         'and query (a regular expression: where it occurs). ' +
         `Ask for everything you need at once. The answer holds up to ${CONTEXT_BUDGET_BYTES / 1024} KB and says what did not fit. ` +
         'Read further lines with read_repository_file (fromLine, toLine). Read-only.',
      inputSchema: z.object({
         paths: z.array(z.string()).max(40).optional().describe('Files, relative to the repository root, e.g. src/app/page.tsx.'),
         symbols: z.array(z.string()).max(24).optional().describe('Names to find: functions, classes, types, constants, e.g. checksNote.'),
         query: z.string().optional().describe('An extended regular expression to search for, e.g. MAX_REPAIR_ROUNDS|repairMessage.'),
      }),
      callback: async ({ paths, symbols, query }, context?: ToolContext) => {
         const directory = workdir(context);
         if (!directory) return { error: NO_CHECKOUT };
         if (!paths?.length && !symbols?.length && !query?.trim()) return { error: 'Give paths, symbols or a query.' };
         try {
            return await repositoryContext(await session(), directory, {
               ...(paths ? { paths } : {}),
               ...(symbols ? { symbols } : {}),
               ...(query ? { query } : {}),
            });
         } catch (error) {
            if (error instanceof ExecutionUnavailable) return { error: error.message };
            throw error;
         }
      },
   });

   return [browse, read, context];
}

/**
 * Whole lines of a file from `fromLine`, up to `PAGE_BYTES`. A single line
 * longer than that (minified code) is cut, and the next page starts after it.
 */
export function page(text: string, fromLine: number, lastLine?: number): {
   content: string;
   lines: number;
   fromLine: number;
   toLine: number;
   nextFromLine?: number;
   note?: string;
} {
   const lines = text.split('\n');
   if (lines.length > 1 && lines.at(-1) === '') lines.pop();
   const total = lines.length;
   const start = Math.min(Math.max(1, fromLine), Math.max(1, total));
   // The range asked for, or the file; a page never passes either.
   const end = lastLine === undefined ? total : Math.min(total, Math.max(start, lastLine));
   const kept: string[] = [];
   let used = 0;
   let index = start - 1;
   while (index < end) {
      const line = lines[index]!;
      const cost = Buffer.byteLength(line, 'utf8') + 1;
      if (used + cost > PAGE_BYTES) {
         if (kept.length === 0) {
            kept.push(`${truncateUtf8(line, PAGE_BYTES - 64)} […line cut]`);
            index += 1;
         }
         break;
      }
      kept.push(line);
      used += cost;
      index += 1;
   }
   const toLine = start + kept.length - 1;
   const whole = start === 1 && index >= total;
   const content = kept.join('\n') + (whole && text.endsWith('\n') ? '\n' : '');
   // Everything asked for fitted: no next part to offer, even when the file goes on.
   if (index >= end) return { content, lines: total, fromLine: start, toLine };
   return {
      content,
      lines: total,
      fromLine: start,
      toLine,
      nextFromLine: index + 1,
      note: `Lines ${start}-${toLine} of ${total}. Call read_repository_file again with fromLine ${index + 1} for the next part, only if you need it.`,
   };
}
