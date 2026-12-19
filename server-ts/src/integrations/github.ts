/**
 * The slice of GitHub's API Berry needs to deliver a run's work.
 *
 * Four calls, written directly rather than through a client library. The
 * surface is small enough that a dependency wrapping the whole API would be
 * more to audit than the thing it replaces — and this is code that holds a
 * credential, so what it does should be readable in one sitting.
 *
 * The token is never logged, never included in an error, and never returned.
 * Every failure here reaches an operator, so the messages say what to do
 * about it rather than echoing a response body that might quote a header.
 */

export interface PullRequest {
   number: number;
   url: string;
   state: string;
   /** True when this call created it, false when it already existed. */
   created: boolean;
}

export interface Repository {
   defaultBranch: string;
   /** False when the credential can read the repository but not write to it. */
   canPush: boolean;
}

/** One row in the repository picker. */
export interface RepositoryChoice {
   id: number;
   fullName: string;
   name: string;
   private: boolean;
   defaultBranch: string;
   description?: string;
   /** The account login the repository lives under. */
   owner?: string;
   /** Archived repositories are read-only on GitHub; the picker offers them disabled. */
   archived?: boolean;
   htmlUrl?: string;
   sshUrl?: string;
}

interface RepositoryRow {
   id: number;
   full_name: string;
   name: string;
   private: boolean;
   default_branch?: string;
   description?: string | null;
   permissions?: { push?: boolean };
   archived?: boolean;
   html_url?: string;
   ssh_url?: string;
   owner?: { login?: string };
}

export class GitHubError extends Error {
   override readonly name = 'GitHubError';
   readonly status: number;
   /** What an operator should do, when there is something they can do. */
   readonly remedy: 'reconnect' | 'grant-access' | 'none';
   /**
    * GitHub's own sentence, without the method and path around it. The message
    * is written for an operator's log; this is the part a person on the review
    * page can be shown.
    */
   readonly detail: string;
   /** `METHOD /path`, so a 404 on a tree write is not the same fact as a missing repository. */
   readonly request: string;
   constructor(
      message: string,
      status: number,
      remedy: GitHubError['remedy'] = 'none',
      detail = '',
      request = ''
   ) {
      super(message);
      this.status = status;
      this.remedy = remedy;
      this.detail = detail;
      this.request = request;
   }
}

/**
 * A git-data write GitHub answered 404.
 *
 * That status is what a missing repository gets, and also what a tree gets
 * when it contains `.github/workflows` or `.github/actions` and the token
 * lacks `workflow`. The second one is fixed by reconnecting, so a delivery
 * that died on it is worth one more attempt.
 */
export function gitWriteInvisible(error: unknown): boolean {
   if (!(error instanceof GitHubError) || error.status !== 404) return false;
   return /^POST \/repos\/\S+\/git\/trees(?:\?|$)/.test(error.request);
}

export interface GitHubClientOptions {
   token: string;
   /** Overridden for GitHub Enterprise, and by tests. */
   baseUrl?: string;
   fetch?: typeof globalThis.fetch;
   /** A single call's ceiling. GitHub is fast or it is broken. */
   timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 15_000;
/**
 * The tree sha of a commit with no files. Git stores it by hash alone and
 * never writes the object, so `GET /git/trees/{sha}` answers 404 even when
 * the commit that names it is real.
 */
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export class GitHubClient {
   readonly #token: string;
   readonly #baseUrl: string;
   readonly #fetch: typeof globalThis.fetch;
   readonly #timeoutMs: number;

   constructor(options: GitHubClientOptions) {
      this.#token = options.token;
      this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
      this.#fetch = options.fetch ?? globalThis.fetch;
      this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
   }

   /**
    * The repository, and whether this credential can actually write to it.
    *
    * Checked before a run starts rather than after it has done the work: an
    * agent that spends ten minutes building something and then cannot push has
    * wasted the tokens and the wait.
    */
   async repository(owner: string, name: string): Promise<Repository> {
      const body = await this.#json<{
         default_branch?: unknown;
         permissions?: { push?: unknown };
      }>('GET', `/repos/${encode(owner)}/${encode(name)}`);

      return {
         defaultBranch: typeof body.default_branch === 'string' ? body.default_branch : 'main',
         // Absent permissions means the token is not scoped to say — treated as
         // "cannot", because guessing yes is what produces the failure above.
         canPush: body.permissions?.push === true,
      };
   }

   /**
    * The first commit on a repository that has none, on `branch`.
    *
    * The Git database answers 409 "Git Repository is empty" until something
    * has been committed, including while GitHub is still provisioning a
    * repository it just created. The contents API is the call that creates
    * that first commit and the branch. The file is removed in the commit
    * after, so the branch tip has nothing a later branch can conflict with.
    * The commit sha comes back from those writes: reading the ref can still
    * say the repository is empty for a moment after the branch exists.
    */
   async seedEmptyBranch(input: { owner: string; name: string; branch: string }): Promise<string> {
      const present = await this.#branchCommit(input.owner, input.name, input.branch);
      if (present) return present;
      const root = `/repos/${encode(input.owner)}/${encode(input.name)}`;
      const path = 'README.md';
      const message = `Initial commit on ${input.branch}`;
      try {
         const created = await this.#whileEmpty(() =>
            this.#json<{ commit?: { sha?: unknown }; content?: { sha?: unknown } }>(
               'PUT',
               `${root}/contents/${path}`,
               {
                  message,
                  content: Buffer.from('\n', 'utf8').toString('base64'),
                  branch: input.branch,
               }
            )
         );
         const commit = created.commit?.sha;
         const blob = created.content?.sha;
         if (typeof commit !== 'string' || typeof blob !== 'string') {
            throw new GitHubError('GitHub did not confirm the initial commit', 0);
         }
         try {
            const removed = await this.#whileEmpty(() =>
               this.#json<{ commit?: { sha?: unknown } }>('DELETE', `${root}/contents/${path}`, {
                  message,
                  sha: blob,
                  branch: input.branch,
               })
            );
            if (typeof removed.commit?.sha === 'string') return removed.commit.sha;
         } catch (error) {
            // The branch exists either way. Leaving the placeholder is still a
            // repository a run can check out.
            if (!(error instanceof GitHubError)) throw error;
         }
         return commit;
      } catch (error) {
         const head = await this.#branchCommit(input.owner, input.name, input.branch);
         if (head) return head;
         throw error;
      }
   }

   /** The branch tip, or null when the repository has no commits yet. */
   async #branchCommit(owner: string, name: string, branch: string): Promise<string | null> {
      const ref = await this.branchHead(owner, name, branch);
      if (ref) return ref;
      // The git-ref read answers 409 for an empty repository and, briefly,
      // for one whose first commit just landed. The branches API is the
      // other way to see the tip.
      try {
         const found = await this.#json<{ commit?: { sha?: unknown } }>(
            'GET',
            `/repos/${encode(owner)}/${encode(name)}/branches/${encode(branch)}`
         );
         return typeof found.commit?.sha === 'string' ? found.commit.sha : null;
      } catch (error) {
         if (error instanceof GitHubError && (error.status === 404 || error.status === 409)) return null;
         throw error;
      }
   }

   /** Retries while GitHub is still provisioning an empty repository. */
   async #whileEmpty<T>(call: () => Promise<T>): Promise<T> {
      let last: GitHubError | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
         try {
            return await call();
         } catch (error) {
            if (!(error instanceof GitHubError) || error.status !== 409) throw error;
            last = error;
            await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
         }
      }
      throw last ?? new GitHubError('GitHub is still preparing the repository', 409);
   }

   async branchHead(owner: string, name: string, branch: string): Promise<string | null> {
      try {
         const ref = await this.#json<{ object: { sha: string } }>('GET', `/repos/${encode(owner)}/${encode(name)}/git/ref/heads/${encode(branch)}`);
         return ref.object.sha;
      } catch (error) {
         // No such branch is a 404; a repository with no commits at all
         // answers 409 "Git Repository is empty". Neither has a head, and the
         // envelope builder gives an empty repository its first commit.
         if (error instanceof GitHubError && (error.status === 404 || error.status === 409)) return null;
         throw error;
      }
   }

   async archive(owner: string, name: string, commit: string): Promise<Response> {
      const response = await this.#fetch(`${this.#baseUrl}/repos/${encode(owner)}/${encode(name)}/tarball/${encode(commit)}`, {
         headers: { authorization: `Bearer ${this.#token}`, 'user-agent': 'berry' },
         signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new GitHubError('Could not retrieve the repository snapshot', response.status);
      return response;
   }

   /** Git data API only: no author-controlled checkout, hooks, commands or Git configuration. */
   async publishCandidate(input: {
      owner: string; name: string; branch: string; baseCommit: string; defaultCommit: string;
      expectedHead: string | null; message: string; timestamp: string;
      files: Array<{ path: string; mode: '100644' | '100755' | '120000'; content: string | null }>;
      /**
       * The default branch head a conflict-resolution run merged in. The
       * candidate was measured against that commit's tree, so the new tree is
       * built on it, and the commit gets both parents — the task branch first,
       * as `git merge` on the branch would write it. Only a commit descended
       * from the default branch head makes a conflicting pull request
       * mergeable, and it does so as a fast-forward of the branch: no force.
       */
      mergeParent?: string | null;
      authorizePaths?: (files: string[]) => Promise<void>;
   }): Promise<{ commit: string; files: string[] }> {
      const root = `/repos/${encode(input.owner)}/${encode(input.name)}`;
      const treeCommit = input.mergeParent ?? input.baseCommit;
      const parent = await this.#json<{ tree: { sha: string } }>('GET', `${root}/git/commits/${encode(treeCommit)}`);
      const tree: Array<{ path: string; mode: string; type: 'blob'; sha: string | null }> = [];
      // Blob creation is content-addressed and independent per file. Posting one
      // at a time made publication latency scale with file count; bounded waves
      // preserve provider headroom while turning eight round trips into one.
      const concurrency = 8;
      for (let from = 0; from < input.files.length; from += concurrency) {
         const wave = await Promise.all(
            input.files.slice(from, from + concurrency).map(async (file) => {
               const blob =
                  file.content === null
                     ? null
                     : await this.#json<{ sha: string }>('POST', `${root}/git/blobs`, {
                          content: file.content,
                          encoding: 'base64',
                       });
               return {
                  path: file.path,
                  mode: file.mode,
                  type: 'blob' as const,
                  sha: blob?.sha ?? null,
               };
            })
         );
         tree.push(...wave);
      }
      // An empty parent is not an object GitHub will accept as `base_tree`.
      // The new files are the whole tree.
      // One request carries every entry, a deletion included (a null sha,
      // no blob): removing a vendored folder is tens of thousands of them,
      // which takes GitHub longer than a lookup, so the wait grows with it.
      const nextTree = await this.#json<{ sha: string }>(
         'POST',
         `${root}/git/trees`,
         {
            ...(parent.tree.sha === EMPTY_TREE_SHA ? {} : { base_tree: parent.tree.sha }),
            tree,
         },
         Math.max(this.#timeoutMs, Math.min(300_000, 30_000 + tree.length * 10))
      );
      const commit = await this.#json<{ sha: string }>('POST', `${root}/git/commits`, {
         message: input.message, tree: nextTree.sha,
         parents: input.mergeParent ? [input.baseCommit, input.mergeParent] : [input.baseCommit],
         author: { name: 'Berry', email: 'agent@berry.invalid', date: input.timestamp },
         committer: { name: 'Berry', email: 'agent@berry.invalid', date: input.timestamp },
      });
      // Complete policy paths are derived from provider trees, never the runtime's display summary.
      const entries = async (sha: string) => {
         const value = await this.#tree(root, sha);
         if (value.truncated) throw new GitHubError('Repository tree exceeds the complete review manifest limit', 0);
         return new Map(value.tree.filter((entry) => entry.type !== 'tree').map((entry) => [entry.path, `${entry.mode}:${entry.sha}`]));
      };
      const defaultParent = input.defaultCommit === treeCommit
         ? parent
         : await this.#json<{ tree: { sha: string } }>('GET', `${root}/git/commits/${encode(input.defaultCommit)}`);
      const [before, after] = await Promise.all([entries(defaultParent.tree.sha), entries(nextTree.sha)]);
      const files = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
      await input.authorizePaths?.(files);
      const head = await this.branchHead(input.owner, input.name, input.branch);
      if (head === commit.sha) return { commit: commit.sha, files };
      if (head !== input.expectedHead) throw new GitHubError('The branch changed during this run; integrate the collaborator changes before retrying', 409);
      if (head === null) {
         await this.#json('POST', `${root}/git/refs`, { ref: `refs/heads/${input.branch}`, sha: commit.sha });
      } else {
         await this.#json('PATCH', `${root}/git/refs/heads/${encode(input.branch)}`, { sha: commit.sha, force: false });
      }
      return { commit: commit.sha, files };
   }

   /**
    * The stored identity of one repository: its numeric id and canonical name.
    *
    * Berry stores the id beside the name so a rename does not orphan a link,
    * and the id is GitHub's to assign — never the caller's to supply. This is
    * the resolve step a project's repository link runs through before the
    * write. A 404 (missing, or unseen by this credential) surfaces as a
    * `GitHubError` with remedy `grant-access`, which the caller maps to a 422.
    */
   async resolveRepository(owner: string, name: string): Promise<RepositoryChoice> {
      const body = await this.#json<RepositoryRow>(
         'GET',
         `/repos/${encode(owner)}/${encode(name)}`
      );
      return {
         id: Number(body.id),
         fullName: String(body.full_name),
         name: String(body.name),
         private: Boolean(body.private),
         defaultBranch: String(body.default_branch ?? 'main'),
         ...(typeof body.description === 'string' && body.description !== ''
            ? { description: body.description }
            : {}),
      };
   }

   /**
    * Opens the pull request, or returns the one that is already there.
    *
    * A retried run pushes to the same branch, and GitHub answers 422 for a
    * second pull request from it. That is not an error — the pull request the
    * caller wanted exists — so it is looked up and returned instead.
    */
   /**
    * Repositories this credential can push to, most recently touched first.
    *
    * Filtered to what the agent could actually work in: a repository the
    * person can only read would appear in the picker, be chosen, and fail at
    * the push — after a run had already done the work.
    *
    * Paged to a ceiling rather than exhaustively. Someone with 900
    * repositories does not scroll to find one; they type. The cap keeps a
    * settings page from making nine API calls before it can draw.
    */
   async listRepositories(
      options: { maxPages?: number; credential?: 'user' | 'installation' } = {}
   ): Promise<RepositoryChoice[]> {
      const maxPages = options.maxPages ?? 3;
      // Which endpoint depends on what the token *is*, not on preference. A
      // GitHub App installation token cannot read `/user/repos` — there is no
      // user behind it — and answers 403 "Resource not accessible by
      // integration". Its equivalent is `/installation/repositories`, which
      // returns the repositories the installation was granted.
      const installation = options.credential === 'installation';
      const collected: RepositoryChoice[] = [];
      for (let page = 1; page <= maxPages; page += 1) {
         const path = installation
            ? `/installation/repositories?per_page=100&page=${page}`
            : `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`;
         const payload = await this.#json<RepositoryRow[] | { repositories?: RepositoryRow[] }>(
            'GET',
            path
         );
         // `/installation/repositories` wraps its page in an object; the user
         // endpoint returns a bare array.
         const rows = Array.isArray(payload) ? payload : (payload.repositories ?? []);
         for (const row of rows) {
            // For a *user* token, the per-repository `permissions` object is the
            // honest signal, and filtering on it keeps a repository the person
            // can only read out of the picker — chosen, it would fail at the
            // push after a run had already done the work.
            //
            // For an *installation* token that object is not meaningful: an
            // installation which genuinely grants `contents` was observed
            // reporting `pull:false, push:false` on every repository. Filtering
            // on it emptied the picker for a working installation. What an
            // installation may do is decided by the App's granted permissions,
            // not per repository, so every granted repository is listed and the
            // capability is reported alongside the list instead.
            if (!installation && row.permissions?.push !== true) continue;
            const fullName = String(row.full_name);
            collected.push({
               id: Number(row.id),
               fullName,
               name: String(row.name),
               private: Boolean(row.private),
               defaultBranch: String(row.default_branch ?? 'main'),
               ...(typeof row.description === 'string' && row.description !== ''
                  ? { description: row.description }
                  : {}),
               owner: typeof row.owner?.login === 'string' ? row.owner.login : (fullName.split('/')[0] ?? ''),
               archived: row.archived === true,
               // GitHub always sends both; built from the name only if a
               // stubbed or older answer leaves them out.
               htmlUrl: typeof row.html_url === 'string' ? row.html_url : `https://github.com/${fullName}`,
               ...(typeof row.ssh_url === 'string' ? { sshUrl: row.ssh_url } : {}),
            });
         }
         if (rows.length < 100) break;
      }
      return collected;
   }

   /**
    * The unified diff of a pull request, as GitHub renders it.
    *
    * Bounded by the caller: a diff is the reviewer's evidence, and a reviewer
    * handed three megabytes of generated code is not reviewing anything.
    */
   async pullRequestDiff(owner: string, name: string, number: number): Promise<string> {
      const path = `/repos/${encode(owner)}/${encode(name)}/pulls/${number}`;
      let response: Response;
      try {
         response = await this.#fetch(`${this.#baseUrl}${path}`, {
            method: 'GET',
            signal: AbortSignal.timeout(this.#timeoutMs),
            headers: {
               authorization: `Bearer ${this.#token}`,
               accept: 'application/vnd.github.diff',
               'x-github-api-version': '2022-11-28',
               'user-agent': 'berry',
            },
         });
      } catch {
         throw new GitHubError(`GitHub is unreachable: GET ${path}`, 0, 'none');
      }
      if (!response.ok) throw await this.#failure(response, 'GET', path);
      return response.text();
   }

   async openPullRequest(input: {
      owner: string;
      name: string;
      head: string;
      base: string;
      title: string;
      body: string;
   }): Promise<PullRequest> {
      try {
         const created = await this.#json<PullRequestBody>(
            'POST',
            `/repos/${encode(input.owner)}/${encode(input.name)}/pulls`,
            {
               head: input.head,
               base: input.base,
               title: input.title,
               body: input.body,
            }
         );
         return toPullRequest(created, true);
      } catch (error) {
         if (!(error instanceof GitHubError) || error.status !== 422) throw error;
         const existing = await this.findPullRequest(input);
         if (existing) return existing;
         // A 422 with no pull request behind it is a real refusal — an empty
         // diff, a base that does not exist — and saying "already open" would
         // be a lie that sends someone looking for a link that is not there.
         throw error;
      }
   }

   /**
    * Merges a pull request, returning what GitHub said rather than throwing.
    *
    * A refusal is an ordinary answer here, not an exception: 405 is "not
    * mergeable" (a conflict, a failing required check, a protected branch) and
    * 409 is "the head moved under you". Both are things the author has to fix,
    * so the caller turns them into work rather than into an error — which is why
    * they come back as `{ merged: false, reason }` instead of as a throw. A
    * transport failure or a bad credential still throws.
    */
   /**
    * Whether a pull request is merged, whether it is still open, and whether
    * GitHub already knows it conflicts with its base.
    *
    * `conflicts` is true only on GitHub's definite answer (`mergeable: false`
    * in state `dirty`). GitHub computes mergeability lazily, so "not known
    * yet" is common and reads as false: the merge attempt that follows gives
    * the real answer.
    */
   async pullRequestState(
      owner: string,
      name: string,
      number: number
   ): Promise<{
      merged: boolean;
      open: boolean;
      conflicts: boolean;
      base: string | null;
      /** The base branch's tip. A delivery merge names this as its second parent. */
      baseSha: string | null;
      /** GitHub's pull request id, when the payload names one. */
      githubId: number | null;
      repoId: number | null;
      title: string;
      url: string;
      headRef: string;
      headSha: string | null;
   }> {
      const pull = await this.#json<{
         id?: unknown;
         merged?: boolean;
         state?: string;
         title?: unknown;
         html_url?: unknown;
         mergeable?: boolean | null;
         mergeable_state?: string;
         head?: { ref?: unknown; sha?: unknown };
         base?: { ref?: unknown; sha?: unknown; repo?: { id?: unknown } };
      }>('GET', `/repos/${encode(owner)}/${encode(name)}/pulls/${number}`);
      const numeric = (value: unknown): number | null =>
         typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
      return {
         merged: pull.merged === true,
         open: pull.state === 'open',
         conflicts: pull.mergeable === false && pull.mergeable_state === 'dirty',
         base: typeof pull.base?.ref === 'string' ? pull.base.ref : null,
         baseSha: typeof pull.base?.sha === 'string' ? pull.base.sha : null,
         githubId: numeric(pull.id),
         repoId: numeric(pull.base?.repo?.id),
         title: typeof pull.title === 'string' ? pull.title : '',
         url: typeof pull.html_url === 'string' ? pull.html_url : '',
         headRef: typeof pull.head?.ref === 'string' ? pull.head.ref : '',
         headSha: typeof pull.head?.sha === 'string' ? pull.head.sha : null,
      };
   }

   /**
    * A pull request as GitHub's REST API returns it: the same object a
    * `pull_request` webhook carries, so the webhook's handler can read it.
    */
   async pullRequestObject(owner: string, name: string, number: number): Promise<Record<string, unknown>> {
      return this.#json<Record<string, unknown>>('GET', `/repos/${encode(owner)}/${encode(name)}/pulls/${number}`);
   }

   /** Parent commits, oldest first. A merge's first parent is the branch that received it. */
   async commitParents(owner: string, name: string, sha: string): Promise<string[]> {
      const commit = await this.#json<{ parents?: Array<{ sha?: unknown }> }>(
         'GET',
         `/repos/${encode(owner)}/${encode(name)}/commits/${encode(sha)}`
      );
      return (commit.parents ?? []).flatMap((parent) => (typeof parent.sha === 'string' ? [parent.sha] : []));
   }

   /**
    * Brings a pull request's branch up to date with its base, on GitHub.
    *
    * GitHub writes the merge commit itself, and only when there is nothing to
    * reconcile: a branch that conflicts answers 422 and is left alone, which is
    * the case that goes to the author instead. A refusal is an answer, not a
    * throw — the callers are keeping other pull requests fresh after a merge.
    */
   async updatePullRequestBranch(owner: string, name: string, number: number): Promise<{ updated: boolean; reason: string | null }> {
      try {
         await this.#json('PUT', `/repos/${encode(owner)}/${encode(name)}/pulls/${number}/update-branch`, {});
         return { updated: true, reason: null };
      } catch (error) {
         if (error instanceof GitHubError && error.status === 422) {
            return { updated: false, reason: error.detail || 'GitHub could not update the branch' };
         }
         throw error;
      }
   }

   /**
    * Where two commits diverged, and how far `head` is behind `base`.
    *
    * Null when they share no history. The file list the comparison also
    * returns is ignored: it is capped, and a rename folds two paths into one,
    * so the trees are read instead (see `treeEntries`).
    */
   async mergeBase(owner: string, name: string, base: string, head: string): Promise<{ commit: string; behindBy: number } | null> {
      try {
         const compared = await this.#json<{ merge_base_commit?: { sha?: unknown }; behind_by?: unknown }>(
            'GET',
            `/repos/${encode(owner)}/${encode(name)}/compare/${encode(base)}...${encode(head)}?per_page=1`
         );
         const commit = compared.merge_base_commit?.sha;
         if (typeof commit !== 'string') return null;
         return { commit, behindBy: typeof compared.behind_by === 'number' ? compared.behind_by : 0 };
      } catch (error) {
         if (error instanceof GitHubError && error.status === 404) return null;
         throw error;
      }
   }

   /**
    * Writes one file to a branch as a commit of its own.
    *
    * `sha` is the blob being replaced, which makes the write conditional: if the
    * file on the branch is no longer that blob — someone pushed, an agent
    * delivered — GitHub answers 409 and nothing is written. Without it the file
    * is expected not to exist yet.
    */
   async putFile(input: { owner: string; name: string; branch: string; path: string; content: string; message: string; sha: string | null }): Promise<{ commit: string; blob: string }> {
      const path = input.path.split('/').map(encode).join('/');
      const value = await this.#json<{ commit?: { sha?: unknown }; content?: { sha?: unknown } }>(
         'PUT',
         `/repos/${encode(input.owner)}/${encode(input.name)}/contents/${path}`,
         {
            message: input.message,
            content: Buffer.from(input.content, 'utf8').toString('base64'),
            branch: input.branch,
            ...(input.sha ? { sha: input.sha } : {}),
         }
      );
      if (typeof value.commit?.sha !== 'string' || typeof value.content?.sha !== 'string') throw new GitHubError('GitHub did not confirm the commit', 0);
      return { commit: value.commit.sha, blob: value.content.sha };
   }

   /**
    * Removes one file from a branch as a commit of its own.
    *
    * `sha` is the blob being removed, so a file that moved on the branch is
    * left where it is.
    */
   async deleteFile(input: { owner: string; name: string; branch: string; path: string; message: string; sha: string }): Promise<{ commit: string }> {
      const path = input.path.split('/').map(encode).join('/');
      const value = await this.#json<{ commit?: { sha?: unknown } }>(
         'DELETE',
         `/repos/${encode(input.owner)}/${encode(input.name)}/contents/${path}`,
         { message: input.message, sha: input.sha, branch: input.branch }
      );
      if (typeof value.commit?.sha !== 'string') throw new GitHubError('GitHub did not confirm the commit', 0);
      return { commit: value.commit.sha };
   }

   /** Where a pull request's branch stands: the commit a reviewer is looking at, and its name. */
   async pullRequestHead(owner: string, name: string, number: number): Promise<{ commit: string; branch: string | null }> {
      const pull = await this.#json<{ head?: { sha?: unknown; ref?: unknown } }>('GET', `/repos/${encode(owner)}/${encode(name)}/pulls/${number}`);
      if (typeof pull.head?.sha !== 'string') throw new GitHubError('GitHub returned a pull request with no head commit', 0);
      return { commit: pull.head.sha, branch: typeof pull.head.ref === 'string' ? pull.head.ref : null };
   }

   /**
    * What a pull request does to each path, up to GitHub's listing limit of
    * 3000. A rename is the new path, modified. `sha` is the file's blob: for a
    * deleted file the last one it had, which is how it can still be read.
    */
   async pullRequestChanges(owner: string, name: string, number: number): Promise<Array<{ path: string; status: 'added' | 'modified' | 'deleted'; sha: string | null }>> {
      const changes: Array<{ path: string; status: 'added' | 'modified' | 'deleted'; sha: string | null }> = [];
      for (let page = 1; page <= 30; page += 1) {
         const files = await this.#json<Array<{ filename?: unknown; status?: unknown; sha?: unknown }>>('GET', `/repos/${encode(owner)}/${encode(name)}/pulls/${number}/files?per_page=100&page=${page}`);
         for (const file of files) {
            if (typeof file.filename !== 'string') continue;
            changes.push({
               path: file.filename,
               status: file.status === 'added' ? 'added' : file.status === 'removed' ? 'deleted' : 'modified',
               sha: typeof file.sha === 'string' ? file.sha : null,
            });
         }
         if (files.length < 100) break;
      }
      return changes;
   }

   /** Every file of a commit's tree, by path. Throws when GitHub cuts the listing short. */
   async treeEntries(owner: string, name: string, commit: string): Promise<Map<string, TreeEntry>> {
      const root = `/repos/${encode(owner)}/${encode(name)}`;
      const parent = await this.#json<{ tree: { sha: string } }>('GET', `${root}/git/commits/${encode(commit)}`);
      const value = await this.#tree(root, parent.tree.sha);
      if (value.truncated) throw new GitHubError('Repository tree exceeds the complete listing limit', 0);
      return new Map(
         value.tree
            .filter((entry) => entry.type !== 'tree')
            .map((entry) => [entry.path, { sha: entry.sha, mode: entry.mode, type: entry.type, size: entry.size ?? 0 }])
      );
   }

   /**
    * One tree, recursive. The empty tree is no files: GitHub has no object
    * for that sha and answers 404, which is otherwise how a missing
    * repository is reported.
    */
   async #tree(
      root: string,
      sha: string
   ): Promise<{
      truncated: boolean;
      tree: Array<{ path: string; sha: string; mode: string; type: string; size?: number }>;
   }> {
      try {
         return await this.#json('GET', `${root}/git/trees/${encode(sha)}?recursive=1`);
      } catch (error) {
         if (error instanceof GitHubError && error.status === 404 && sha === EMPTY_TREE_SHA) {
            return { truncated: false, tree: [] };
         }
         throw error;
      }
   }

   /** One blob's bytes. */
   async blob(owner: string, name: string, sha: string): Promise<Buffer> {
      const value = await this.#json<{ content?: unknown; encoding?: unknown }>(
         'GET',
         `/repos/${encode(owner)}/${encode(name)}/git/blobs/${encode(sha)}`
      );
      if (typeof value.content !== 'string') throw new GitHubError('GitHub returned a blob with no content', 0);
      return Buffer.from(value.content, value.encoding === 'base64' ? 'base64' : 'utf8');
   }

   async mergePullRequest(input: {
      owner: string;
      name: string;
      number: number;
      /** The commit title. GitHub composes one when this is absent. */
      title?: string;
      method?: 'merge' | 'squash' | 'rebase';
      /** Refuse to merge a branch that changed since its review. */
      expectedHeadSha?: string;
   }): Promise<{ merged: boolean; sha: string | null; reason: string | null; conflict: boolean }> {
      try {
         const result = await this.#json<{ merged?: boolean; sha?: string; message?: string }>(
            'PUT',
            `/repos/${encode(input.owner)}/${encode(input.name)}/pulls/${input.number}/merge`,
            {
               merge_method: input.method ?? 'squash',
               ...(input.expectedHeadSha ? { sha: input.expectedHeadSha } : {}),
               ...(input.title ? { commit_title: input.title } : {}),
            }
         );
         const reason = result.merged === true ? null : (result.message ?? 'GitHub did not merge it');
         return { merged: result.merged === true, sha: result.sha ?? null, reason, conflict: isMergeConflict(reason) };
      } catch (error) {
         if (error instanceof GitHubError && (error.status === 405 || error.status === 409)) {
            // GitHub's sentence alone. The reason is shown to the person who
            // pressed Approve and quoted to the author, and neither is helped
            // by the method and path of the call that carried it.
            const reason = error.detail || 'GitHub refused the merge';
            return { merged: false, sha: null, reason, conflict: isMergeConflict(reason) };
         }
         throw error;
      }
   }

   /** The open pull request from a branch, or null. */
   async findPullRequest(input: {
      owner: string;
      name: string;
      head: string;
   }): Promise<PullRequest | null> {
      const query = new URLSearchParams({
         head: `${input.owner}:${input.head}`,
         state: 'open',
         per_page: '1',
      });
      const found = await this.#json<PullRequestBody[]>(
         'GET',
         `/repos/${encode(input.owner)}/${encode(input.name)}/pulls?${query}`
      );
      const first = Array.isArray(found) ? found[0] : undefined;
      return first ? toPullRequest(first, false) : null;
   }

   async #json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
      let response: Response;
      try {
         response = await this.#fetch(`${this.#baseUrl}${path}`, {
            method,
            signal: AbortSignal.timeout(timeoutMs ?? this.#timeoutMs),
            headers: {
               // Bearer, not `token`: it is what GitHub Apps and fine-grained
               // tokens both accept.
               authorization: `Bearer ${this.#token}`,
               accept: 'application/vnd.github+json',
               'x-github-api-version': '2022-11-28',
               // GitHub refuses a request without one.
               'user-agent': 'berry',
               ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
         });
      } catch (cause) {
         throw new GitHubError(`GitHub is unreachable: ${method} ${path}`, 0, 'none');
      }

      if (!response.ok) throw await this.#failure(response, method, path);
      return (await response.json()) as T;
   }

   async #failure(response: Response, method: string, path: string): Promise<GitHubError> {
      // Read for the message GitHub wrote, which is usually the useful part.
      const detail = await response
         .json()
         .then((body: unknown) =>
            typeof body === 'object' && body !== null && 'message' in body
               ? String((body as { message: unknown }).message)
               : ''
         )
         .catch(() => '');

      switch (response.status) {
         case 401:
            return new GitHubError('the GitHub credential was rejected', 401, 'reconnect');
         case 403:
            // Rate limiting and permission both land here; the message tells
            // them apart and an operator needs to know which.
            return new GitHubError(
               `GitHub refused the request: ${detail || 'forbidden'}`,
               403,
               /rate limit/i.test(detail) ? 'none' : 'grant-access'
            );
         case 404: {
            // A token that cannot see a repository gets 404, not 403. A tree
            // write that includes a workflow file gets the same status when
            // the token lacks `workflow`, and GitHub's own sentence is often
            // just "Not Found". The path is what tells the two apart.
            const request = `${method} ${path}`;
            const gitWrite = method === 'POST' && /\/git\/trees(?:\?|$)/.test(path);
            const said = detail && detail !== 'Not Found' ? ` GitHub said: ${detail}.` : '';
            const scope = gitWrite
               ? ' A tree that includes .github/workflows or .github/actions gets this status when the token lacks the workflow scope.'
               : '';
            return new GitHubError(
               `the repository does not exist, or this connection cannot see it.${said}${scope} (${request})`,
               404,
               'grant-access',
               detail,
               request
            );
         }
         default:
            return new GitHubError(
               `GitHub ${method} ${path} failed: ${response.status}${detail ? ` ${detail}` : ''}`,
               response.status,
               'none',
               detail
            );
      }
   }
}

/** One file of a commit's tree. `type` is `blob`, or `commit` for a submodule. */
export interface TreeEntry {
   sha: string;
   mode: string;
   type: string;
   size: number;
}

/**
 * Whether a refused merge was refused for a content conflict.
 *
 * GitHub answers 405 for every "not mergeable" — a conflict, a failing
 * required check, a protected branch — and only the sentence tells them
 * apart. It matters which: a conflict is work the author can do, and the
 * others are not.
 */
export function isMergeConflict(reason: string | null): boolean {
   return reason !== null && /merge conflict|has conflicts/i.test(reason);
}

interface PullRequestBody {
   number?: unknown;
   html_url?: unknown;
   state?: unknown;
}

function toPullRequest(body: PullRequestBody, created: boolean): PullRequest {
   if (typeof body.number !== 'number' || typeof body.html_url !== 'string') {
      throw new GitHubError('GitHub returned a pull request with no number or url', 0);
   }
   return {
      number: body.number,
      url: body.html_url,
      state: typeof body.state === 'string' ? body.state : 'open',
      created,
   };
}

/** Path segments are interpolated, so an owner containing a slash cannot escape. */
function encode(segment: string): string {
   return encodeURIComponent(segment);
}
