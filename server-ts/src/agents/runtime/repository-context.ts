import type { ExecutionSession } from '../../execution/driver.ts';
import { getBytes } from '../../execution/bytes.ts';
import { shellQuote } from '../checkout.ts';
import { INSTALLED_DIRECTORIES } from '../installed-directories.ts';

/**
 * What an agent needs to start on a change, in one call.
 *
 * A Vibe run on TEA-18 spent 53 of its 80 commands reading: `grep -n` for a
 * name, then `sed -n 90,340p`, `136,264p`, `191,236p` of the same file, one
 * model turn (about four seconds) each. This answers the files, the names and
 * the pattern it was after at once: an outline of each file with line numbers,
 * a small file whole, the code around each definition of a name, and where the
 * pattern occurs. Everything inside one byte budget, since every result stays
 * in the conversation and is resent on every later step.
 */

/** Bytes one answer holds at most. */
export const CONTEXT_BUDGET_BYTES = 48 * 1024;

/** A file this size or under is returned whole rather than outlined. */
export const WHOLE_FILE_BYTES = 8 * 1024;

const MAX_PATHS = 20;
const MAX_SYMBOLS = 12;
const MAX_OUTLINE = 150;
/** Search hits kept per symbol, and for the pattern. */
const MAX_HITS = 30;
/** Lines kept of a single hit or outline entry. */
const MAX_LINE = 200;
/** Lines shown before and after a definition. */
const BEFORE = 3;
const AFTER = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface ContextRequest {
   paths?: readonly string[];
   symbols?: readonly string[];
   query?: string;
}

export interface OutlineEntry {
   line: number;
   text: string;
}

export interface Excerpt {
   fromLine: number;
   toLine: number;
   content: string;
}

export interface FileContext {
   path: string;
   found: boolean;
   lines?: number;
   sizeBytes?: number;
   /** The file itself, when it is small enough. */
   content?: string;
   outline?: OutlineEntry[];
   excerpts?: Excerpt[];
   error?: string;
}

export interface Hit {
   path: string;
   line: number;
   text: string;
   /** Whether the line declares the symbol rather than uses it. */
   definition?: boolean;
}

export interface RepositoryContext {
   files: FileContext[];
   symbols: Array<{ name: string; hits: Hit[]; truncated: boolean }>;
   matches?: { query: string; hits: Hit[]; truncated: boolean; error?: string };
   /** What did not fit, and how to get it. */
   omitted: string[];
}

/** A path under the checkout, or null when it leaves it. */
function inside(path: string): string | null {
   const trimmed = path.trim().replace(/^\.\/+/, '');
   if (trimmed === '' || trimmed === '.' || trimmed.startsWith('/') || trimmed.split('/').includes('..')) return null;
   return trimmed;
}

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'do', 'with', 'await', 'new', 'typeof']);

/**
 * Lines that declare something, by the file's extension. Line patterns, not a
 * parser: cheap, every language at once, and an outline only has to point.
 */
function declares(path: string): ((line: string) => boolean) | null {
   const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
   switch (extension) {
      case 'ts': case 'tsx': case 'mts': case 'cts': case 'js': case 'jsx': case 'mjs': case 'cjs': {
         const top = /^(export\s+)?(default\s+)?(declare\s+)?(async\s+)?(abstract\s+)?(function\*?|class|interface|type|enum|const|let|var|namespace)\s+[A-Za-z_$]/;
         const member = /^\s{2,4}(public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+|override\s+|get\s+|set\s+)*#?([A-Za-z_$][\w$]*)\s*(<[^>]*>)?\(/;
         const testCase = /^\s*(test|describe|it)(\.\w+)?\(/;
         return (line) => {
            if (top.test(line) || /^export\s*\{/.test(line) || testCase.test(line)) return true;
            const name = member.exec(line)?.[2];
            return name !== undefined && !KEYWORDS.has(name) && /\)\s*(:\s*[^=;]+)?\{\s*$/.test(line);
         };
      }
      case 'py':
         return (line) => /^\s*(async\s+)?(def|class)\s+\w/.test(line);
      case 'go':
         return (line) => /^(func|type|var|const)\s/.test(line);
      case 'rs':
         return (line) => /^\s*(pub(\([\w:]+\))?\s+)?(async\s+)?(unsafe\s+)?(fn|struct|enum|trait|impl|mod|type|const|static|macro_rules!)\b/.test(line);
      case 'php':
         return (line) => /^\s*((abstract|final|readonly)\s+)*(class|interface|trait|enum)\s+\w/.test(line) || /^\s*((public|protected|private|static|abstract|final)\s+)*function\s+&?\w/.test(line);
      case 'rb':
         return (line) => /^\s*(def|class|module)\s+\S/.test(line);
      case 'java': case 'kt': case 'kts': case 'cs': case 'swift': case 'scala':
         return (line) => /^\s*((public|private|protected|internal|static|final|abstract|override|open|data|sealed|inline|suspend|async)\s+)*(class|interface|enum|record|struct|fun|func|object|protocol|extension|trait|def)\s+\w/.test(line);
      case 'md': case 'mdx':
         return (line) => /^#{1,4}\s/.test(line);
      case 'sql':
         return (line) => /^\s*(create|alter)\s+(table|index|unique\s+index|view|function|type|trigger)\b/i.test(line);
      default:
         return null;
   }
}

function clip(text: string): string {
   return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text;
}

export function outline(path: string, lines: readonly string[]): OutlineEntry[] {
   const test = declares(path);
   if (!test) return [];
   const entries: OutlineEntry[] = [];
   for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (test(line)) entries.push({ line: index + 1, text: clip(line.trimEnd()) });
   }
   if (entries.length <= MAX_OUTLINE) return entries;
   // Too many: a module's private constants go first, so its functions,
   // classes and exports still show.
   return entries.filter((entry) => !/^(const|let|var)\s/.test(entry.text)).slice(0, MAX_OUTLINE);
}

/** Line ranges around the given lines, merged where they meet. */
export function ranges(lines: readonly number[], total: number): Array<[number, number]> {
   const sorted = [...new Set(lines)].sort((a, b) => a - b);
   const merged: Array<[number, number]> = [];
   for (const line of sorted) {
      const from = Math.max(1, line - BEFORE);
      const to = Math.min(total, line + AFTER);
      const last = merged.at(-1);
      if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
      else merged.push([from, to]);
   }
   return merged;
}

/**
 * Whether a line declares this name: a declaring keyword right before it
 * (`function checksNote`, `interface CommandToolScope`, `def run`), or a
 * method or property of that name opening its body. A call, an import or a
 * test whose title mentions it is a use.
 */
export function definesName(symbol: string, text: string): boolean {
   const name = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
   const keyword = new RegExp(
      `(^|[\\s(])(function\\*?|class|interface|type|enum|const|let|var|namespace|def|fn|func|struct|trait|impl|mod|module|object|record|protocol|macro_rules!)\\s+${name}(?![\\w$])`
   );
   if (keyword.test(text) && !/^\s*(import|from)\b/.test(text)) return true;
   const member = new RegExp(
      `^((public|private|protected|static|async|readonly|override|get|set|abstract)\\s+)*#?${name}\\s*(<[^>]*>)?\\([^)]*\\)?\\s*(:\\s*[^=;]+)?\\{\\s*$`
   );
   return member.test(text) && !KEYWORDS.has(symbol);
}

/** Source 0, tests 1, docs 2. */
function rank(path: string): number {
   if (/\.(md|mdx|txt|rst)$/i.test(path)) return 2;
   if (/(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[\w]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/.test(path)) return 1;
   return 0;
}

function wordIn(symbol: string, text: string): boolean {
   const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
   return new RegExp(`(^|[^\\w$])${escaped}([^\\w$]|$)`).test(text);
}

/**
 * `git grep` over what the repository tracks and what is new but not
 * ignored, so a dependency folder or a build never answers; plain grep
 * without the installed folders when the checkout is not a repository.
 */
function searchCommand(patterns: readonly string[], fixed: boolean): string {
   const flags = fixed ? '-F -w' : '-E';
   const each = patterns.map((pattern) => `-e ${shellQuote(pattern)}`).join(' ');
   const skip = ['.git', ...INSTALLED_DIRECTORIES].map((name) => `--exclude-dir=${shellQuote(name)}`).join(' ');
   // Left out even where .gitignore does not name them.
   const excluded = INSTALLED_DIRECTORIES.map((name) => shellQuote(`:(exclude,glob)**/${name}/**`)).join(' ');
   return (
      `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then ` +
      `git grep --untracked -n -I --no-color ${flags} ${each} -- . ${excluded} ; ` +
      `else grep -rnI ${flags} ${skip} ${each} . ; fi 2>&1 | head -n 600`
   );
}

function parseHits(stdout: string): Hit[] | string {
   const hits: Hit[] = [];
   for (const raw of stdout.split('\n')) {
      if (raw === '') continue;
      const match = /^(?:\.\/)?(.+?):(\d+):(.*)$/.exec(raw);
      if (!match) {
         // grep's own complaint (a bad pattern) comes back on the same stream.
         if (hits.length === 0 && /(grep|fatal):/.test(raw)) return raw;
         continue;
      }
      hits.push({ path: match[1]!, line: Number(match[2]), text: clip(match[3]!.trim()) });
   }
   return hits;
}

async function search(session: ExecutionSession, directory: string, patterns: readonly string[], fixed: boolean): Promise<Hit[] | string> {
   const result = await session.exec(searchCommand(patterns, fixed), { cwd: directory, timeoutMs: 30_000 });
   return parseHits(result.stdout);
}

/** A file's text, or why there is none. */
async function readText(session: ExecutionSession, directory: string, path: string): Promise<{ text: string; size: number } | { error: string } | null> {
   try {
      const bytes = await getBytes(session, path, { maxBytes: MAX_FILE_BYTES, cwd: directory });
      if (!bytes) return null;
      return { text: Buffer.from(bytes).toString('utf8'), size: bytes.byteLength };
   } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
   }
}

function splitLines(text: string): string[] {
   const lines = text.split('\n');
   if (lines.length > 1 && lines.at(-1) === '') lines.pop();
   return lines;
}

function excerpt(lines: readonly string[], from: number, to: number): Excerpt {
   return { fromLine: from, toLine: to, content: lines.slice(from - 1, to).join('\n') };
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

export async function repositoryContext(
   session: ExecutionSession,
   directory: string,
   request: ContextRequest,
   budget = CONTEXT_BUDGET_BYTES
): Promise<RepositoryContext> {
   const omitted: string[] = [];
   const paths: string[] = [];
   for (const path of request.paths ?? []) {
      const relative = inside(path);
      if (relative === null) omitted.push(`${path}: outside the repository`);
      else if (!paths.includes(relative)) paths.push(relative);
   }
   if (paths.length > MAX_PATHS) omitted.push(`${paths.splice(MAX_PATHS).join(', ')}: more than ${MAX_PATHS} files; ask for them in another call`);
   const symbols = [...new Set((request.symbols ?? []).map((symbol) => symbol.trim()).filter((symbol) => symbol !== ''))];
   if (symbols.length > MAX_SYMBOLS) omitted.push(`${symbols.splice(MAX_SYMBOLS).join(', ')}: more than ${MAX_SYMBOLS} names; ask for them in another call`);
   const query = request.query?.trim() ?? '';

   // The searches and the reads are independent: run them together.
   const [symbolHits, queryHits, texts] = await Promise.all([
      symbols.length > 0 ? search(session, directory, symbols, true) : Promise.resolve([] as Hit[]),
      query !== '' ? search(session, directory, [query], false) : Promise.resolve(null),
      Promise.all(paths.map((path) => readText(session, directory, path))),
   ]);

   const symbolResults: RepositoryContext['symbols'] = symbols.map((name) => {
      const all = typeof symbolHits === 'string' ? [] : symbolHits.filter((hit) => wordIn(name, hit.text));
      const marked = all.map((hit) => (definesName(name, hit.text) ? { ...hit, definition: true } : hit));
      // Definitions first, and the source before its tests and its docs:
      // where a name is declared is what is usually wanted.
      marked.sort((a, b) => Number(b.definition ?? false) - Number(a.definition ?? false) || rank(a.path) - rank(b.path));
      return { name, hits: marked.slice(0, MAX_HITS), truncated: marked.length > MAX_HITS };
   });
   const matches = queryHits === null
      ? undefined
      : typeof queryHits === 'string'
         ? { query, hits: [], truncated: false, error: queryHits }
         : { query, hits: queryHits.slice(0, MAX_HITS), truncated: queryHits.length > MAX_HITS };

   const result: RepositoryContext = { files: [], symbols: symbolResults, ...(matches ? { matches } : {}), omitted };
   let used = size(result);

   // Lines worth showing in each file: the definitions of the names asked for,
   // and the pattern's hits.
   const focus = new Map<string, number[]>();
   const mark = (hit: Hit) => focus.set(hit.path, [...(focus.get(hit.path) ?? []), hit.line]);
   for (const entry of symbolResults) entry.hits.filter((hit) => hit.definition).forEach(mark);
   for (const hit of matches?.hits ?? []) if (paths.includes(hit.path)) mark(hit);

   // A file defining a name that was not asked for is read too, after them.
   const extra = [...focus.keys()].filter((path) => !paths.includes(path)).slice(0, MAX_PATHS - Math.min(paths.length, MAX_PATHS));
   const extraTexts = await Promise.all(extra.map((path) => readText(session, directory, path)));
   const all = [...paths.map((path, index) => [path, texts[index]] as const), ...extra.map((path, index) => [path, extraTexts[index]] as const)];

   for (const [path, read] of all) {
      let file: FileContext;
      if (read === null || read === undefined) file = { path, found: false };
      else if ('error' in read) file = { path, found: true, error: read.error };
      else {
         const lines = splitLines(read.text);
         const asked = paths.includes(path);
         if (asked && read.size <= WHOLE_FILE_BYTES) {
            file = { path, found: true, lines: lines.length, sizeBytes: read.size, content: read.text };
         } else {
            const around = focus.get(path) ?? [];
            file = {
               path,
               found: true,
               lines: lines.length,
               sizeBytes: read.size,
               ...(asked ? { outline: outline(path, lines) } : {}),
               excerpts: ranges(around, lines.length).map(([from, to]) => excerpt(lines, from, to)),
            };
         }
      }
      const cost = size(file) + 1;
      if (used + cost <= budget) {
         result.files.push(file);
         used += cost;
         continue;
      }
      // Too big whole: keep what points (the outline), drop the code.
      const pointer: FileContext = { path: file.path, found: file.found, ...(file.lines !== undefined ? { lines: file.lines } : {}), ...(file.outline ? { outline: file.outline } : {}) };
      if (file.content !== undefined) pointer.outline = outline(path, splitLines(file.content));
      const pointerCost = size(pointer) + 1;
      if (used + pointerCost <= budget) {
         result.files.push(pointer);
         used += pointerCost;
         omitted.push(`${path}: its code did not fit; read the lines you need with read_repository_file (fromLine, toLine)`);
      } else {
         omitted.push(`${path}: did not fit; ask for it in another call`);
      }
   }
   return result;
}
