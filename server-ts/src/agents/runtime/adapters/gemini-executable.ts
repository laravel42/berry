import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

export interface GeminiExecutable {
   command: string;
   path: string;
}

interface SearchOptions {
   env?: NodeJS.ProcessEnv;
   home?: string;
   execPath?: string;
}

function absoluteDirectories(values: readonly (string | undefined)[]): string[] {
   // Relative PATH entries would resolve against a task checkout or temporary
   // working directory. Only workstation installation directories are eligible.
   return [...new Set(values.filter((value): value is string => Boolean(value && isAbsolute(value))))];
}

async function nodeVersionBins(root: string, suffix: string[]): Promise<string[]> {
   const versions = await readdir(root).catch(() => []);
   return versions
      .filter((version) => /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version))
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
      .slice(0, 32)
      .map((version) => join(root, version, ...suffix));
}

async function executableFile(file: string): Promise<boolean> {
   try {
      await access(file, constants.X_OK);
      return (await stat(file)).isFile();
   } catch {
      return false;
   }
}

/**
 * Resolve installed Gemini executables without a login shell, an npm install,
 * a network request, or a scan of the repository. The normal PATH wins;
 * known package-manager homes cover desktop/service processes with a sparse
 * PATH. Preserve symlink paths so a version-manager's sibling Node binary
 * remains the interpreter of Gemini's env-based shebang.
 */
export async function findGeminiExecutables(options: SearchOptions = {}): Promise<GeminiExecutable[]> {
   const env = options.env ?? process.env;
   const home = options.home ?? homedir();
   const execPath = options.execPath ?? process.execPath;
   const rooted = (value: string | undefined, fallback: string): string =>
      value && isAbsolute(value) ? value : fallback;
   const xdgData = rooted(env.XDG_DATA_HOME, join(home, '.local', 'share'));
   const nvm = rooted(env.NVM_DIR, join(home, '.nvm'));
   const fnm = rooted(env.FNM_DIR, join(xdgData, 'fnm'));
   const asdf = rooted(env.ASDF_DATA_DIR, join(home, '.asdf'));
   const mise = rooted(env.MISE_DATA_DIR, join(xdgData, 'mise'));
   const volta = rooted(env.VOLTA_HOME, join(home, '.volta'));
   const prefix = env.NPM_CONFIG_PREFIX || env.npm_config_prefix;
   const versionBins = (await Promise.all([
      nodeVersionBins(join(nvm, 'versions', 'node'), ['bin']),
      nodeVersionBins(join(fnm, 'node-versions'), ['installation', 'bin']),
      nodeVersionBins(join(home, '.fnm', 'node-versions'), ['installation', 'bin']),
      nodeVersionBins(join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), ['installation', 'bin']),
      nodeVersionBins(join(asdf, 'installs', 'nodejs'), ['bin']),
      nodeVersionBins(join(mise, 'installs', 'node'), ['bin']),
   ])).flat();
   const dirs = absoluteDirectories([
      ...(env.PATH ?? '').split(delimiter),
      dirname(execPath),
      env.PNPM_HOME, env.FNM_MULTISHELL_PATH, env.XDG_BIN_HOME,
      env.HOMEBREW_PREFIX && isAbsolute(env.HOMEBREW_PREFIX) ? join(env.HOMEBREW_PREFIX, 'bin') : undefined,
      env.BUN_INSTALL && isAbsolute(env.BUN_INSTALL) ? join(env.BUN_INSTALL, 'bin') : undefined,
      prefix && isAbsolute(prefix) ? join(prefix, 'bin') : undefined,
      join(volta, 'bin'), join(asdf, 'shims'), join(mise, 'shims'),
      join(home, '.local', 'bin'), join(home, 'bin'),
      join(home, '.npm-global', 'bin'), join(home, '.npm', 'bin'),
      join(home, '.bun', 'bin'), join(home, 'Library', 'pnpm'),
      join(xdgData, 'pnpm'), join(home, '.linuxbrew', 'bin'), join(home, '.nix-profile', 'bin'),
      ...versionBins,
      '/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin',
      '/usr/bin', '/bin',
   ]);
   const override = env.BERRY_GEMINI_CLI_PATH?.trim();
   // An explicit administrator override is authoritative, not silently replaced.
   const candidates = override
      ? (isAbsolute(override) ? [override] : [])
      : dirs.map((dir) => join(dir, 'gemini'));
   const found = await Promise.all(candidates.map(async (command) =>
      await executableFile(command)
         ? { command, path: absoluteDirectories([dirname(command), ...dirs]).join(delimiter) }
         : null
   ));
   return found.filter((entry): entry is GeminiExecutable => entry !== null);
}
