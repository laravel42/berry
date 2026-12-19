import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { BearerResolver } from '../auth/credentials.ts';
import type { BoardRepository } from '../core/boards.ts';
import { InvalidParent, type Comment, type CommentRepository } from '../core/comments.ts';
import {
   apiStatusToDb,
   dbStatusToApi,
   InvalidTransition,
   OpenPullRequest,
   ProjectNotFound,
   type Issue,
   type IssuePatch,
   type IssueRepository,
} from '../core/issues.ts';
import type { Project, ProjectPatch, ProjectRepository } from '../core/projects.ts';
import type { Sql } from '../db/pool.ts';
import { json } from '../http/app.ts';
import { ApiError } from '../http/errors.ts';
import { readJson } from '../http/json-body.ts';
import type { Mount } from '../http/registry.ts';
import { domain, Forbidden, NotFound } from '../identity/errors.ts';
import type { Permission } from '../identity/roles.ts';
import type { Workspace } from '../identity/repository.ts';
import type { Membership, WorkspacePatch, WorkspaceRepository } from '../identity/workspaces.ts';
import { InvalidPluginInput } from '../plugins/errors.ts';
import type { PluginRepository } from '../plugins/repository.ts';
import { validStorageKey, type PluginRuntimeStore } from '../plugins/runtime-store.ts';
import {
   actorId,
   personalTokenScopes,
   requireApiCredential,
   requirePlugin,
   requireScope,
   type ApiPrincipal,
   type PublicApiVariables,
} from '../public-api/auth.ts';
import type { Broadcaster } from '../realtime/hub.ts';

/**
 * `/v1` — Berry's public API for programs and plugins.
 *
 * Deliberately small and separate from `/api/v1`: it has its own credential
 * rules (tokens only, with scopes) and its own response shapes, so the
 * product API can keep evolving with the frontend without breaking scripts.
 * Every issue read and write still goes through the same membership check as
 * the product API, as the token's owner — for a plugin, the member who
 * installed it.
 */

export interface PublicApiOptions {
   /** J's `personalTokenResolver(sql)`. */
   personalTokens: Pick<BearerResolver, 'resolve'>;
   sql: Sql;
   issues: IssueRepository;
   comments: CommentRepository;
   boards: BoardRepository;
   projects: ProjectRepository;
   workspaces: WorkspaceRepository;
   plugins: PluginRuntimeStore | null;
   /** Null without INTEGRATION_ENCRYPTION_KEY: a plugin cannot read its sealed secrets. */
   installations: PluginRepository | null;
   broadcaster?: Broadcaster | undefined;
   clock?: () => Date;
}

const STATUSES = ['backlog', 'todo', 'inProgress', 'inReview', 'done', 'blocked', 'cancelled'] as const;
const PRIORITIES = ['none', 'urgent', 'high', 'medium', 'low'] as const;
const PROJECT_STATUSES = ['planned', 'active', 'paused', 'completed', 'cancelled'] as const;
const PROJECT_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
const PROJECT_HEALTHS = ['noUpdate', 'onTrack', 'atRisk', 'offTrack'] as const;
const HEALTH_TO_DB: Record<string, string> = {
   noUpdate: 'no_update',
   onTrack: 'on_track',
   atRisk: 'at_risk',
   offTrack: 'off_track',
};
const HEALTH_TO_API: Record<string, string> = {
   no_update: 'noUpdate',
   on_track: 'onTrack',
   at_risk: 'atRisk',
   off_track: 'offTrack',
};


const patchSchema = z
   .object({
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(100_000).nullable().optional(),
      status: z.enum(STATUSES).optional(),
      priority: z.enum(PRIORITIES).optional(),
   })
   .strict()
   .refine((value) => Object.keys(value).length > 0, 'Name at least one field to change.');

const commentSchema = z
   .object({
      body: z.string().trim().min(1).max(50_000),
      parentId: z.uuid().nullable().optional(),
   })
   .strict();

const issueCreateSchema = z
   .object({
      boardId: z.uuid(),
      title: z.string().trim().min(1).max(500),
      description: z.string().max(100_000).nullable().optional(),
      status: z.enum(STATUSES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      projectId: z.uuid().nullable().optional(),
      assignee: z
         .object({ type: z.enum(['user', 'agent']), id: z.uuid() })
         .nullable()
         .optional(),
      startDate: z.iso.date().nullable().optional(),
      dueDate: z.iso.date().nullable().optional(),
      sortOrder: z.number().int().min(0).optional(),
   })
   .strict();

const projectCreateSchema = z
   .object({
      /** Required of a personal token; a plugin token is bound to its workspace already. */
      workspaceId: z.uuid().optional(),
      name: z.string().trim().min(1).max(200),
      description: z.string().max(100_000).nullable().optional(),
      status: z.enum(PROJECT_STATUSES).optional(),
      priority: z.enum(PROJECT_PRIORITIES).optional(),
      health: z.enum(PROJECT_HEALTHS).optional(),
      startDate: z.iso.date().nullable().optional(),
      targetDate: z.iso.date().nullable().optional(),
   })
   .strict();

const projectPatchSchema = z
   .object({
      name: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(100_000).nullable().optional(),
      status: z.enum(PROJECT_STATUSES).optional(),
      priority: z.enum(PROJECT_PRIORITIES).optional(),
      health: z.enum(PROJECT_HEALTHS).optional(),
      startDate: z.iso.date().nullable().optional(),
      targetDate: z.iso.date().nullable().optional(),
   })
   .strict()
   .refine((value) => Object.keys(value).length > 0, 'Name at least one field to change.');

const WORKSPACE_SLUG = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;
const SLUG_MESSAGE = 'Slug must contain 2 to 50 lowercase letters, digits, or hyphens.';

const workspaceCreateSchema = z
   .object({
      name: z.string().trim().min(1).max(100),
      slug: z.string().trim().toLowerCase().regex(WORKSPACE_SLUG, SLUG_MESSAGE),
      description: z.string().max(5000).nullable().optional(),
   })
   .strict();

const workspacePatchSchema = z
   .object({
      name: z.string().trim().min(1).max(100).optional(),
      slug: z.string().trim().toLowerCase().regex(WORKSPACE_SLUG, SLUG_MESSAGE).optional(),
      description: z.string().max(5000).nullable().optional(),
   })
   .strict()
   .refine((value) => Object.keys(value).length > 0, 'Name at least one field to change.');

const memberRoleSchema = z
   .object({ role: z.enum(['owner', 'admin', 'member', 'viewer']) })
   .strict();

const storageSchema = z.object({ value: z.json() }).strict();

export function publicApiMounts(options: PublicApiOptions): Mount[] {
   return [{ prefix: '/v1', handler: publicApiRoutes(options) }];
}

function publicApiRoutes(options: PublicApiOptions): Hono<{ Variables: PublicApiVariables }> {
   const route = new Hono<{ Variables: PublicApiVariables }>();
   const clock = options.clock ?? (() => new Date());
   route.use(
      '*',
      requireApiCredential({
         personalTokens: options.personalTokens,
         plugins: options.plugins,
         personalScopes: personalTokenScopes(options.sql),
      })
   );

   route.get('/context', async (context) => {
      const principal = context.get('principal');
      if (principal.kind === 'user') {
         const workspaces = await options.sql`
            SELECT w.id, w.name, w.slug, m.role::text AS role
              FROM workspace_memberships AS m
              JOIN workspaces AS w ON w.id = m.workspace_id AND w.deleted_at IS NULL
             WHERE m.user_id = ${principal.user.id}
             ORDER BY w.created_at, w.id`;
         return json({
            principal: { type: 'user', id: principal.user.id, name: principal.user.name, email: principal.user.email },
            scopes: principal.scopes,
            workspaces: workspaces.map((w) => ({ id: w.id, name: w.name, slug: w.slug, role: w.role })),
         });
      }
      const [workspace] = await options.sql`
         SELECT id, name, slug FROM workspaces WHERE id = ${principal.plugin.workspaceId}`;
      return json({
         principal: {
            type: 'plugin',
            installationId: principal.plugin.installationId,
            pluginKey: principal.plugin.pluginKey,
         },
         scopes: principal.scopes,
         workspaces: workspace ? [{ id: workspace.id, name: workspace.name, slug: workspace.slug, role: null }] : [],
      });
   });

   route.get('/self', async (context) => {
      const plugin = requirePlugin(context.get('principal'));
      const installations = options.installations;
      if (!installations) {
         throw new ApiError(412, 'PLUGINS_NOT_CONFIGURED', 'Plugins need INTEGRATION_ENCRYPTION_KEY to hold their secrets.');
      }
      const installation = await installations.get(plugin.workspaceId, plugin.installationId);
      const secrets = await installations.openSecrets(plugin.workspaceId, plugin.installationId);
      const response = json({ config: installation.config, secrets });
      response.headers.set('Cache-Control', 'no-store');
      return response;
   });

   route.get('/issues', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'issues:read');
      const boardId = z.uuid().safeParse(context.req.query('boardId') ?? '');
      if (!boardId.success) throw new ApiError(422, 'VALIDATION_FAILED', 'boardId must be a UUID.');
      const scope = await options.boards
         .authorize(actorId(principal), boardId.data, 'product.read')
         .catch(mapBoardError);
      if (principal.kind === 'plugin' && scope.workspaceId !== principal.plugin.workspaceId) {
         throw ApiError.notFound('Board');
      }
      const first = pageSize(context.req.query('first'));
      const statuses = z.enum(STATUSES).array().safeParse(splitParam(context.req.query('status')));
      const priorities = z.enum(PRIORITIES).array().safeParse(splitParam(context.req.query('priority')));
      if (!statuses.success || !priorities.success) {
         throw new ApiError(422, 'VALIDATION_FAILED', 'status and priority take comma-separated known values.');
      }
      const found = await options.issues.list({
         boardId: boardId.data,
         statuses: statuses.data.length > 0 ? statuses.data.map(apiStatusToDb) : null,
         priorities: priorities.data.length > 0 ? priorities.data : null,
         assignee: null,
         query: context.req.query('q') ?? null,
         after: null,
         limit: first,
      });
      return json({ nodes: found.map(serializeIssue) });
   });

   route.post('/issues', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'issues:write');
      const body = await readJson(context, issueCreateSchema);
      const scope = await options.boards
         .authorize(actorId(principal), body.boardId, 'product.write')
         .catch(mapBoardError);
      // A plugin is bound to one workspace; a board outside it does not exist.
      if (principal.kind === 'plugin' && scope.workspaceId !== principal.plugin.workspaceId) {
         throw ApiError.notFound('Board');
      }
      // `in_review` and `done` cannot be an issue's first state: both mean work
      // has already been through a stage that never happened.
      const status = body.status ?? 'backlog';
      if (status === 'inReview' || status === 'done') {
         throw new ApiError(409, 'INVALID_TRANSITION', `An issue cannot start as ${status}.`);
      }
      if (
         body.startDate !== undefined && body.startDate !== null &&
         body.dueDate !== undefined && body.dueDate !== null &&
         body.startDate > body.dueDate
      ) {
         throw new ApiError(422, 'VALIDATION_FAILED', 'startDate must not be after dueDate.');
      }
      if (body.assignee) {
         const present = await options.issues.assigneeExistsInWorkspace(
            scope.workspaceId, body.assignee.type, body.assignee.id
         );
         if (!present) {
            throw new ApiError(422, 'VALIDATION_FAILED', 'assignee is not a member of this workspace.');
         }
      }
      const sortOrder = body.sortOrder ?? (await nextSortOrder(options.sql, body.boardId));
      const created = await options.issues
         .create({
            boardId: body.boardId,
            title: body.title,
            description: body.description ?? null,
            status: apiStatusToDb(status),
            priority: body.priority ?? 'none',
            sortOrder,
            startDate: body.startDate ?? null,
            dueDate: body.dueDate ?? null,
            assignee: body.assignee ?? null,
            project: body.projectId ?? null,
            createdBy: actorId(principal),
         })
         .catch((error: unknown) => {
            if (error instanceof ProjectNotFound) {
               throw new ApiError(422, 'VALIDATION_FAILED', 'projectId does not name a project in this workspace.');
            }
            return mapIssueError(error);
         });
      await publish(options.broadcaster, created.events);
      return json(serializeIssue(created.issue), 201);
   });

   route.get('/issues/:ref', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'issues:read');
      const issue = await loadIssue(options, principal, context.req.param('ref'), 'product.read');
      return json(serializeIssue(issue));
   });

   route.patch('/issues/:ref', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'issues:write');
      const issue = await loadIssue(options, principal, context.req.param('ref'), 'product.write');
      const body = await readJson(context, patchSchema);
      const patch: IssuePatch = {
         descriptionSet: body.description !== undefined,
         dueDateSet: false,
         assigneeSet: false,
         projectSet: false,
         ...(body.title !== undefined ? { title: body.title } : {}),
         ...(body.description !== undefined ? { description: body.description } : {}),
         ...(body.status !== undefined ? { status: apiStatusToDb(body.status) } : {}),
         ...(body.priority !== undefined ? { priority: body.priority } : {}),
      };
      const result = await options.issues
         .update({ issueId: issue.id, patch, actorId: actorId(principal) })
         .catch((error: unknown) => {
            if (error instanceof InvalidTransition) {
               throw new ApiError(409, 'INVALID_TRANSITION', `Cannot move from ${error.from} to ${error.to}.`);
            }
            if (error instanceof OpenPullRequest) {
               throw new ApiError(409, 'OPEN_PULL_REQUEST', error.message);
            }
            return mapIssueError(error);
         });
      await publish(options.broadcaster, result.events);
      return json(serializeIssue(result.issue));
   });

   route.get('/issues/:ref/comments', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'comments:read');
      const issue = await loadIssue(options, principal, context.req.param('ref'), 'product.read');
      const first = pageSize(context.req.query('first'));
      const found = await options.comments.list(issue.id, null, first);
      return json({ nodes: found.map(serializeComment) });
   });

   route.post('/issues/:ref/comments', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'comments:write');
      const issue = await loadIssue(options, principal, context.req.param('ref'), 'comments.write');
      const body = await readJson(context, commentSchema);
      const created = await options.comments
         .create({
            issueId: issue.id,
            authorId: actorId(principal),
            body: body.body,
            parentId: body.parentId ?? null,
            createdAt: clock().toISOString(),
         })
         .catch((error: unknown) => {
            if (error instanceof InvalidParent) {
               throw new ApiError(422, 'INVALID_PARENT', 'A reply must hang off a top-level comment on this issue.');
            }
            return mapIssueError(error);
         });
      await publish(options.broadcaster, [created.event]);
      return json(serializeComment(created.comment), 201);
   });

   route.get('/projects', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'projects:read');
      const workspaceId = await resolveWorkspace(options, principal, context.req.query('workspaceId') ?? null, 'product.read');
      const first = pageSize(context.req.query('first'));
      const status = optionalEnum(context.req.query('status'), PROJECT_STATUSES);
      const priority = optionalEnum(context.req.query('priority'), PROJECT_PRIORITIES);
      const found = await options.projects.list(
         workspaceId,
         { query: context.req.query('q') ?? '', status, priority },
         null,
         first
      );
      return json({ nodes: found.map(serializeProject) });
   });

   route.post('/projects', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'projects:write');
      const body = await readJson(context, projectCreateSchema);
      const workspaceId = await resolveWorkspace(options, principal, body.workspaceId ?? null, 'product.write');
      const created = await options.projects
         .create({
            workspaceId,
            name: body.name,
            description: body.description ?? null,
            status: body.status ?? 'planned',
            priority: body.priority ?? 'none',
            ...(body.health !== undefined ? { health: HEALTH_TO_DB[body.health] } : {}),
            startDate: body.startDate ?? null,
            targetDate: body.targetDate ?? null,
            githubRepoId: null,
            githubRepoFullName: null,
            createdBy: actorId(principal),
         })
         .catch(mapProjectError);
      return json(serializeProject(created), 201);
   });

   route.get('/projects/:id', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'projects:read');
      const project = await loadProject(options, principal, context.req.param('id'), 'product.read');
      return json(serializeProject(project));
   });

   route.patch('/projects/:id', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'projects:write');
      const project = await loadProject(options, principal, context.req.param('id'), 'product.write');
      const body = await readJson(context, projectPatchSchema);
      const patch: ProjectPatch = {
         descriptionSet: body.description !== undefined,
         startDateSet: body.startDate !== undefined,
         targetDateSet: body.targetDate !== undefined,
         githubRepoSet: false,
         gitlabRepoSet: false,
         leadSet: false,
         ...(body.name !== undefined ? { name: body.name } : {}),
         ...(body.description !== undefined ? { description: body.description } : {}),
         ...(body.status !== undefined ? { status: body.status } : {}),
         ...(body.priority !== undefined ? { priority: body.priority } : {}),
         ...(body.health !== undefined ? { health: HEALTH_TO_DB[body.health] } : {}),
         ...(body.startDate !== undefined ? { startDate: body.startDate } : {}),
         ...(body.targetDate !== undefined ? { targetDate: body.targetDate } : {}),
      };
      const updated = await options.projects
         .update(project.workspaceId, project.id, patch)
         .catch(mapProjectError);
      return json(serializeProject(updated));
   });

   route.get('/workspaces', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'workspaces:read');
      const first = pageSize(context.req.query('first'));
      // A plugin is bound to one workspace; that one is all it lists. Read
      // directly: filtering its installer's first page lost it whenever the
      // installer belonged to more workspaces than one page holds.
      if (principal.kind === 'plugin') {
         const own = await domain('Workspace', () => options.workspaces.get(principal.plugin.workspaceId, principal.plugin.installedBy));
         return json({ nodes: [serializeWorkspace(own)], pageInfo: { hasNextPage: false } });
      }
      const found = await options.workspaces.list(principal.user.id, null, first + 1);
      return json({
         nodes: found.slice(0, first).map(serializeWorkspace),
         pageInfo: { hasNextPage: found.length > first },
      });
   });

   route.post('/workspaces', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'workspaces:write');
      refusePlugin(principal, 'create workspaces; it is bound to one workspace');
      const body = await readJson(context, workspaceCreateSchema);
      // The public API takes no Idempotency-Key header; a fresh key per call
      // means a retry is simply a new create, and a taken slug is a 409.
      const { workspace } = await domain('Workspace', () =>
         options.workspaces.create({
            actorId: principal.user.id,
            name: body.name,
            slug: body.slug,
            description: body.description ?? null,
            idempotencyKey: randomUUID(),
            fingerprint: createHash('sha256').update(JSON.stringify(body)).digest(),
         })
      );
      return json(serializeWorkspace(workspace), 201);
   });

   route.get('/workspaces/:workspaceId', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'workspaces:read');
      const workspaceId = resolveWorkspaceId(principal, context.req.param('workspaceId'));
      const workspace = await domain('Workspace', () => options.workspaces.get(workspaceId, actorId(principal)));
      return json(serializeWorkspace(workspace));
   });

   route.patch('/workspaces/:workspaceId', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'workspaces:write');
      refusePlugin(principal, "change a workspace's settings");
      const workspaceId = resolveWorkspaceId(principal, context.req.param('workspaceId'));
      const body = await readJson(context, workspacePatchSchema);
      const patch: WorkspacePatch = {
         descriptionSet: body.description !== undefined,
         logoUrlSet: false,
         agentContextSet: false,
         ...(body.name !== undefined ? { name: body.name } : {}),
         ...(body.slug !== undefined ? { slug: body.slug } : {}),
         ...(body.description !== undefined ? { description: body.description } : {}),
      };
      const updated = await domain('Workspace', () =>
         options.workspaces.update(actorId(principal), workspaceId, patch)
      );
      return json(serializeWorkspace(updated));
   });

   route.get('/workspaces/:workspaceId/members', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'workspaces:read');
      const workspaceId = resolveWorkspaceId(principal, context.req.param('workspaceId'));
      const first = pageSize(context.req.query('first'));
      const found = await domain('Workspace', () =>
         options.workspaces.listMembers(actorId(principal), workspaceId, null, first + 1)
      );
      return json({
         nodes: found.slice(0, first).map(serializeMember),
         pageInfo: { hasNextPage: found.length > first },
      });
   });

   route.patch('/workspaces/:workspaceId/members/:userId', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'workspaces:write');
      refusePlugin(principal, "change a member's role");
      const workspaceId = resolveWorkspaceId(principal, context.req.param('workspaceId'));
      const targetId = resolveMemberId(context.req.param('userId'));
      const body = await readJson(context, memberRoleSchema);
      const updated = await domain('Member', () =>
         options.workspaces.updateMemberRole(workspaceId, actorId(principal), targetId, body.role)
      );
      return json(serializeMember(updated));
   });

   route.delete('/workspaces/:workspaceId/members/:userId', async (context) => {
      const principal = context.get('principal');
      requireScope(principal, 'workspaces:write');
      refusePlugin(principal, 'remove a member');
      const workspaceId = resolveWorkspaceId(principal, context.req.param('workspaceId'));
      const targetId = resolveMemberId(context.req.param('userId'));
      await domain('Member', () => options.workspaces.removeMember(workspaceId, actorId(principal), targetId));
      return new Response(null, { status: 204 });
   });

   route.get('/storage', async (context) => {
      const principal = context.get('principal');
      const plugin = requirePlugin(principal);
      requireScope(principal, 'storage:read');
      const store = requireStore(options.plugins);
      const first = pageSize(context.req.query('first'));
      const found = await store.listValues(plugin.installationId, {
         prefix: context.req.query('prefix') ?? '',
         after: context.req.query('after') ?? null,
         limit: first + 1,
      });
      const nodes = found.slice(0, first);
      return json({
         nodes,
         pageInfo: { hasNextPage: found.length > first, endCursor: nodes.at(-1)?.key ?? null },
      });
   });

   route.get('/storage/:key{.+}', async (context) => {
      const principal = context.get('principal');
      const plugin = requirePlugin(principal);
      requireScope(principal, 'storage:read');
      const found = await requireStore(options.plugins).getValue(plugin.installationId, storageKey(context.req.param('key')));
      if (!found) throw ApiError.notFound('Storage key');
      return json(found);
   });

   route.put('/storage/:key{.+}', async (context) => {
      const principal = context.get('principal');
      const plugin = requirePlugin(principal);
      requireScope(principal, 'storage:write');
      const key = storageKey(context.req.param('key'));
      const body = await readJson(context, storageSchema, 100_000);
      try {
         return json(await requireStore(options.plugins).putValue(plugin, key, body.value));
      } catch (error) {
         if (error instanceof InvalidPluginInput) {
            throw new ApiError(422, 'VALIDATION_FAILED', error.fields[0]?.message ?? 'Invalid value.', { fields: error.fields });
         }
         throw error;
      }
   });

   route.delete('/storage/:key{.+}', async (context) => {
      const principal = context.get('principal');
      const plugin = requirePlugin(principal);
      requireScope(principal, 'storage:write');
      await requireStore(options.plugins).deleteValue(plugin.installationId, storageKey(context.req.param('key')));
      return new Response(null, { status: 204 });
   });

   return route;
}

/**
 * The workspace a project call runs in. A plugin token is bound to its own
 * workspace (a `workspaceId` naming another reads as missing); a personal
 * token must name one it belongs to, checked through the same membership query
 * the product API uses.
 */
async function resolveWorkspace(
   options: PublicApiOptions,
   principal: ApiPrincipal,
   workspaceId: string | null,
   permission: Permission
): Promise<string> {
   if (principal.kind === 'plugin') {
      if (workspaceId !== null && workspaceId !== principal.plugin.workspaceId) {
         throw ApiError.notFound('Workspace');
      }
      return principal.plugin.workspaceId;
   }
   if (workspaceId === null) {
      throw new ApiError(422, 'VALIDATION_FAILED', 'workspaceId is required.');
   }
   const scope = await options.projects.authorize(actorId(principal), workspaceId, permission).catch(mapProjectError);
   return scope.workspaceId;
}

async function loadProject(
   options: PublicApiOptions,
   principal: ApiPrincipal,
   projectId: string,
   permission: Permission
): Promise<Project> {
   const workspaceId = await options.projects.workspaceFor(projectId);
   if (workspaceId === null) throw ApiError.notFound('Project');
   // A plugin is bound to one workspace; outside it, a project does not exist.
   if (principal.kind === 'plugin' && workspaceId !== principal.plugin.workspaceId) {
      throw ApiError.notFound('Project');
   }
   await options.projects.authorize(actorId(principal), workspaceId, permission).catch(mapProjectError);
   return options.projects.get(workspaceId, projectId).catch(mapProjectError);
}

async function nextSortOrder(sql: Sql, boardId: string): Promise<number> {
   const [row] = await sql`
      SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM issues WHERE board_id = ${boardId}`;
   return row?.next as number;
}

function splitParam(raw: string | undefined): string[] {
   return (raw ?? '').split(',').map((value) => value.trim()).filter((value) => value.length > 0);
}

function optionalEnum<T extends string>(raw: string | undefined, values: readonly T[]): T | null {
   if (raw === undefined || raw === '') return null;
   if (!(values as readonly string[]).includes(raw)) {
      throw new ApiError(422, 'VALIDATION_FAILED', `Unknown value ${raw}; expected one of ${values.join(', ')}.`);
   }
   return raw as T;
}

function mapBoardError(error: unknown): never {
   if (error instanceof NotFound) throw ApiError.notFound('Board');
   if (error instanceof Forbidden) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
   }
   throw error;
}

function mapProjectError(error: unknown): never {
   if (error instanceof NotFound) throw ApiError.notFound('Project');
   if (error instanceof Forbidden) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
   }
   throw error;
}

async function loadIssue(
   options: PublicApiOptions,
   principal: ApiPrincipal,
   reference: string,
   permission: Permission
): Promise<Issue> {
   const issue = await options.issues.get(reference).catch(mapIssueError);
   // A plugin is bound to one workspace; outside it, an issue does not exist.
   if (principal.kind === 'plugin' && issue.workspaceId !== principal.plugin.workspaceId) {
      throw ApiError.notFound('Issue');
   }
   await options.issues.authorize(actorId(principal), issue.id, permission).catch(mapIssueError);
   return issue;
}

function mapIssueError(error: unknown): never {
   if (error instanceof NotFound) throw ApiError.notFound('Issue');
   if (error instanceof Forbidden) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
   }
   throw error;
}

function requireStore(store: PluginRuntimeStore | null): PluginRuntimeStore {
   if (!store) throw new ApiError(412, 'PLUGINS_NOT_CONFIGURED', 'Plugins are not available on this deployment.');
   return store;
}

function storageKey(raw: string): string {
   if (!validStorageKey(raw)) {
      throw new ApiError(422, 'VALIDATION_FAILED', 'Key must be 1 to 200 URL-safe characters.');
   }
   return raw;
}

async function publish(
   broadcaster: Broadcaster | undefined,
   events: { id: string; type: string; workspaceId: string; boardId: string; payload: string; occurredAt: Date }[]
): Promise<void> {
   if (!broadcaster) return;
   for (const event of events) {
      try {
         await broadcaster.publish({
            id: event.id,
            workspaceId: event.workspaceId,
            boardId: event.boardId,
            type: event.type,
            payload: event.payload,
            occurredAt: event.occurredAt,
         });
      } catch {
         // The outbox row is committed; the SSE replay delivers it on the next poll.
      }
   }
}


/**
 * A list's page size: a whole number from 1 to 100, 50 when absent. A
 * fraction (`first=2.5`) used to reach SQL's LIMIT and fail the request with
 * a 500; anything that is not a number is a 422.
 */
function pageSize(raw: string | undefined): number {
   if (raw === undefined || raw === '') return 50;
   const value = Number(raw);
   if (!Number.isFinite(value)) throw new ApiError(422, 'VALIDATION_FAILED', 'first must be a number from 1 to 100.');
   return Math.min(100, Math.max(1, Math.trunc(value)));
}

/**
 * Membership and a workspace's own settings are a person's to change, not a
 * plugin's: a plugin token acts with its installer's rights, and with
 * `workspaces:write` it could otherwise promote, demote or remove members.
 */
function refusePlugin(principal: ApiPrincipal, action: string): asserts principal is Exclude<ApiPrincipal, { kind: 'plugin' }> {
   if (principal.kind === 'plugin') {
      throw new ApiError(403, 'FORBIDDEN', `A plugin token cannot ${action}.`);
   }
}

/**
 * A workspace route names: a plugin token only ever names its own, and
 * anything else is not an error but a workspace that does not exist.
 */
function resolveWorkspaceId(principal: ApiPrincipal, raw: string): string {
   const parsed = z.uuid().safeParse(raw);
   if (!parsed.success) throw ApiError.notFound('Workspace');
   if (principal.kind === 'plugin' && parsed.data !== principal.plugin.workspaceId) {
      throw ApiError.notFound('Workspace');
   }
   return parsed.data;
}

function resolveMemberId(raw: string): string {
   const parsed = z.uuid().safeParse(raw);
   if (!parsed.success) throw ApiError.notFound('Member');
   return parsed.data;
}

function serializeWorkspace(workspace: Workspace): Record<string, unknown> {
   return {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      description: workspace.description,
      settings: {
         issuePrefix: workspace.settings.issuePrefix,
         defaultRole: workspace.settings.defaultRole,
         allowMemberInvites: workspace.settings.allowMemberInvites,
      },
      role: workspace.role,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
      logoUrl: workspace.logoUrl,
      agentContext: workspace.agentContext,
   };
}

function serializeMember(member: Membership): Record<string, unknown> {
   return {
      userId: member.userId,
      workspaceId: member.workspaceId,
      role: member.role,
      email: member.email,
      name: member.name,
      avatarUrl: member.avatarUrl,
      joinedAt: member.joinedAt,
      updatedAt: member.updatedAt,
   };
}

function serializeIssue(issue: Issue): Record<string, unknown> {
   return {
      id: issue.id,
      identifier: issue.identifier,
      workspaceId: issue.workspaceId,
      boardId: issue.boardId,
      title: issue.title,
      description: issue.description,
      status: dbStatusToApi(issue.status),
      priority: issue.priority,
      dueDate: issue.dueDate,
      assignee: issue.assignee ? { type: issue.assignee.type, id: issue.assignee.id, name: issue.assignee.name } : null,
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
   };
}

function serializeProject(project: Project): Record<string, unknown> {
   return {
      id: project.id,
      workspaceId: project.workspaceId,
      name: project.name,
      description: project.description,
      status: project.status,
      priority: project.priority,
      health: HEALTH_TO_API[project.health] ?? 'noUpdate',
      startDate: project.startDate,
      targetDate: project.targetDate,
      githubRepo: project.githubRepo,
      gitlabRepo: project.gitlabRepo,
      gitRepo: project.gitRepo,
      lead: project.lead,
      createdBy: project.createdBy,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
   };
}

function serializeComment(comment: Comment): Record<string, unknown> {
   return {
      id: comment.id,
      issueId: comment.issueId,
      parentId: comment.parentId,
      body: comment.body,
      author: { type: comment.author.type, id: comment.author.id, name: comment.author.name },
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
   };
}
