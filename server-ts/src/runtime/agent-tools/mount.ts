import { Hono } from 'hono';
import type { Sql } from '../../db/pool.ts';
import type { IssueRepository } from '../../core/issues.ts';
import type { ProjectRepository } from '../../core/projects.ts';
import { json } from '../../http/app.ts';
import { ApiError } from '../../http/errors.ts';
import type { Mount } from '../../http/registry.ts';
import type { ObjectStore } from '../../storage/storage.ts';
import { agentToolAllowlist } from '../../organization/enforcement.ts';
import { registerCoreAgentTools } from './core-tools.ts';
import type { FetchLimits } from './fetch-url.ts';
import { getAgentTool, listAgentTools, type RepositoryLinker } from './registry.ts';
import { resolveTaskToken, type TaskClaims } from './tokens.ts';
import type { GitHubClient } from '../../integrations/github.ts';
import { parseRepository, repositoryParts } from '../../agents/checkout.ts';
import type { GitLabClient } from '../../integrations/gitlab.ts';
import { mergeArchive, planMerge } from '../merge-plan.ts';
import type { SnapshotCache } from './snapshot-cache.ts';

/**
 * `/api/v1/agent-tools`: the only way an agent in a runtime acts on Berry.
 *
 * Authenticated by a task token alone. A session or personal token is
 * refused here, and a task token is refused everywhere else, because
 * `requireSession` dispatches by prefix and has no `berry_task_` branch.
 */
export function agentToolMounts(options: {
   sql: Sql;
   storage: ObjectStore | null;
   issues: Pick<IssueRepository, 'create' | 'update'>;
   projects: Pick<ProjectRepository, 'create'>;
   github?: (workspaceId: string, owner?: string | null) => Promise<GitHubClient>;
   /** The workspace's GitLab connection, for a run whose snapshot is on GitLab. */
   gitlab?: (workspaceId: string) => Promise<Pick<GitLabClient, 'archive'>>;
   /** `link_project_repository`'s resolver and writer; absent without a GitHub integration. */
   repositories?: RepositoryLinker | null;
   /** Test seam: `fetch_url`'s bounds. */
   fetchLimits?: FetchLimits;
   /** Repository archives kept on disk by repository and commit; absent fetches every time. */
   snapshotCache?: SnapshotCache | null;
}): Mount[] {
   registerCoreAgentTools();
   const route = new Hono<{ Variables: { task: TaskClaims; allowed: Set<string> | null } }>();

   route.use('*', async (context, next) => {
      const header = context.req.header('authorization') ?? '';
      const match = /^Bearer (\S+)$/.exec(header);
      const claims = match?.[1] ? await resolveTaskToken(options.sql, match[1]).catch(() => null) : null;
      if (!claims) throw ApiError.unauthorized();
      context.set('task', claims);
      context.set('allowed', await agentToolAllowlist(options.sql, claims.agentId, claims.runId));
      await next();
   });

   route.get('/', (context) => {
      const scopes = context.get('task').scopes;
      const allowed = context.get('allowed');
      return json({
         tools: listAgentTools()
            .filter((tool) => scopes.includes(tool.scope))
            .filter((tool) => allowed === null || allowed.has(tool.name))
            .map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.jsonSchema })),
      });
   });

   route.get('/repository-snapshot', async (context) => {
      const task = context.get('task');
      if (!task.scopes.includes('task:read')) throw ApiError.notFound('Repository snapshot');
      // A conflict-resolution run starts from the default branch head it is
      // merging into; the branch's side arrives as the overlay below.
      const [snapshot] = await options.sql`SELECT s.repository, s.provider, COALESCE(s.merge_parent, s.base_commit) AS commit FROM run_repository_snapshots AS s
         JOIN runs AS r ON r.id = s.run_id JOIN agents AS a ON a.id = r.agent_id
         WHERE s.run_id = ${task.runId} AND r.workspace_id = ${task.workspaceId}
           AND a.archived_at IS NULL AND 'read_repository' = ANY(a.permissions)`;
      if (!snapshot) throw ApiError.notFound('Repository snapshot');
      const provider = snapshot.provider === 'gitlab' ? 'gitlab' : 'github';
      const { owner, name } = repositoryParts(provider, snapshot.repository as string);
      if (provider === 'gitlab' ? !options.gitlab : !options.github) throw ApiError.notFound('Repository snapshot');
      const fetchArchive = async (): Promise<Response> => {
         const client =
            provider === 'gitlab'
               ? options.gitlab ? await options.gitlab(task.workspaceId) : null
               : options.github ? await options.github(task.workspaceId, owner) : null;
         if (!client) throw ApiError.notFound('Repository snapshot');
         return client.archive(owner, name, snapshot.commit as string);
      };
      // A commit's archive never changes, so a retry or a continuation at the
      // same commit is served from disk without asking the host again (and
      // without minting a token for it). Authorization was decided above.
      const body = options.snapshotCache
         ? await options.snapshotCache.open({ workspaceId: task.workspaceId, provider, repository: `${owner}/${name}`, commit: snapshot.commit as string }, fetchArchive)
         : (await fetchArchive()).body;
      if (!body) throw ApiError.notFound('Repository snapshot');
      // Never relay upstream headers, redirect URLs, or credentials to the runtime.
      return new Response(body, { headers: { 'content-type': 'application/gzip', 'cache-control': 'no-store' } });
   });

   /**
    * The task branch's side of a conflict-resolution run, as an archive to
    * unpack over the snapshot (see `runtime/merge-plan.ts`). Rebuilt from the
    * three commits the run was planned with, so it is the same merge the
    * prompt described however the heads have moved since. Bytes only: like the
    * snapshot, it gives the runtime no remote, no history and no credential.
    */
   route.get('/repository-merge', async (context) => {
      const task = context.get('task');
      if (!task.scopes.includes('task:read') || !options.github) throw ApiError.notFound('Repository merge');
      const [snapshot] = await options.sql`SELECT s.repository, s.base_commit, s.merge_parent, s.merge_base, s.created_at FROM run_repository_snapshots AS s
         JOIN runs AS r ON r.id = s.run_id JOIN agents AS a ON a.id = r.agent_id
         WHERE s.run_id = ${task.runId} AND r.workspace_id = ${task.workspaceId} AND s.merge_parent IS NOT NULL
           AND a.archived_at IS NULL AND 'read_repository' = ANY(a.permissions)`;
      if (!snapshot) throw ApiError.notFound('Repository merge');
      const { owner, name } = parseRepository(snapshot.repository as string);
      const client = await options.github(task.workspaceId, owner);
      const plan = await planMerge(client, {
         owner, name, base: snapshot.merge_base as string, ours: snapshot.base_commit as string, theirs: snapshot.merge_parent as string,
      });
      if (!plan) throw ApiError.notFound('Repository merge');
      const archive = await mergeArchive(client, { owner, name, plan, at: new Date(snapshot.created_at as string) });
      return new Response(new Uint8Array(archive), { headers: { 'content-type': 'application/gzip', 'cache-control': 'no-store' } });
   });

   route.post('/:name', async (context) => {
      const task = context.get('task');
      const tool = getAgentTool(context.req.param('name'));
      if (!tool || !task.scopes.includes(tool.scope)) throw ApiError.notFound('Tool');
      const allowed = context.get('allowed');
      if (allowed !== null && !allowed.has(tool.name)) {
         throw new ApiError(403, 'TOOL_NOT_ALLOWED', `${tool.name} is outside this agent's autonomy level`);
      }
      let body: unknown;
      try {
         body = await context.req.json();
      } catch {
         throw ApiError.badRequest('the request body must be JSON');
      }
      const outcome = await tool.run(
         {
            sql: options.sql,
            storage: options.storage,
            issues: options.issues,
            projects: options.projects,
            task,
            repositories: options.repositories ?? null,
            fetchLimits: options.fetchLimits,
         },
         body
      );
      if (!outcome.ok) throw ApiError.badRequest('the tool input is not valid', { issues: outcome.issues });
      return json({ result: outcome.result });
   });

   return [{ prefix: '/api/v1/agent-tools', handler: route }];
}
