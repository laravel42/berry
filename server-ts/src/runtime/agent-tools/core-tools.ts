import { scheduleMention } from '../../runs/followups.ts';
import { callerContract, canDelegate } from '../../organization/delegation.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { artifactPath, BerryArtifactService } from '../../agents/artifact-service.ts';
import { applyFileEdit } from '../../agents/edit-file.ts';
import { insideDirectory, protectedPathReason } from '../../agents/workspace-files.ts';
import { postRunResult } from '../../runs/result-comment.ts';
import { enqueueTask } from '../../runs/queue.ts';
import { ApiError } from '../../http/errors.ts';
import { InvalidTransition, canTransition } from '../../core/issues.ts';
import { issueHasOpenHold } from '../../work/holds.ts';
import { defaultBoardId } from '../../work/batch.ts';
import { setParent } from '../../work/hierarchy.ts';
import { ActiveRunExists } from '../../runs/repository.ts';
import { DependencyCycle, DependencyRepository } from '../../core/dependencies.ts';
import { NotFound } from '../../identity/errors.ts';
import { KnowledgeRepository } from '../../knowledge/repository.ts';
import { DEFAULT_FETCH_LIMITS, FetchRefused, fetchPublicUrl, isTextual, readableHtml } from './fetch-url.ts';
import { getAgentTool, registerAgentTool, type AgentToolContext } from './registry.ts';

/**
 * A file's path on a task, as the file tools take it.
 *
 * The same rules as `run_artifacts_path_safe_ck`, checked here so that an agent
 * that asks for `/tmp/out.js` is told what to send instead. Left to the column,
 * the refusal reaches it as a server error it cannot learn from.
 */
export const artifactPathSchema = z
   .string()
   .min(1)
   .max(1024)
   .refine(
      (value) => {
         const path = artifactPath(value);
         return (
            path.length <= 1024 &&
            !/[\p{Cc}\\]/u.test(path) &&
            path.trim() === path &&
            !path.startsWith('/') &&
            !path.endsWith('/') &&
            !path.includes('//') &&
            !/(^|\/)\.\.?(\/|$)/.test(path)
         );
      },
      {
         message:
            "use a path relative to the task, such as 'notes/plan.md': no leading or trailing '/', no '.' or '..' segments, no '//', no backslashes",
      }
   );

/**
 * The Berry tools every agent has.
 *
 * The workspace always comes from the token's claims, never from the model, so
 * no tool can reach another workspace. The task a tool acts on defaults to the
 * run's own; a tool that takes `task` may name another task by key (ABC-123) or
 * id, which is resolved inside the token's workspace only — a key from another
 * workspace is the same "not found" as one that does not exist. What an agent
 * may do to a task it names is unchanged: the same statuses (never done or
 * cancelled), the same delegation graph, the same autonomy ceiling.
 */

/** Characters of a saved file one read returns; the rest by `from`, as with `fetch_url`. */
const MAX_READ_CHARS = 32_000;
const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
const AGENT_STATUSES = ['todo', 'in_progress', 'in_review', 'blocked'] as const;

function issueOf(context: AgentToolContext): string {
   if (!context.task.issueId) {
      throw ApiError.badRequest('this run is not on a task: name one with `task`, a key like ABC-123');
   }
   return context.task.issueId;
}

/** The optional `task` every task-scoped tool takes. */
const TASK_REF = z
   .string()
   .trim()
   .min(1)
   .max(80)
   .optional()
   .describe('The task to act on: a key like ABC-123, or a task id. Defaults to the task this run is working on.');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASK_KEY = /^[A-Za-z0-9]+-(\d{1,9})$/;

/**
 * The task a tool acts on: the one named by `ref`, resolved inside the run's
 * workspace, else the run's own. Deleted tasks and other workspaces' tasks are
 * not found, alike.
 */
export async function taskOf(context: AgentToolContext, ref: string | undefined): Promise<string> {
   if (!ref) return issueOf(context);
   const workspaceId = context.task.workspaceId;
   if (UUID.test(ref)) {
      const [row] = await context.sql`
         SELECT i.id FROM issues AS i JOIN boards AS b ON b.id = i.board_id
          WHERE i.id = ${ref.toLowerCase()} AND b.workspace_id = ${workspaceId} AND i.deleted_at IS NULL`;
      if (!row) throw ApiError.notFound('Task');
      return row.id as string;
   }
   const key = TASK_KEY.exec(ref);
   if (!key?.[1]) throw ApiError.badRequest('`task` is a task key like ABC-123, or a task id');
   const [row] = await context.sql`
      SELECT i.id FROM issues AS i JOIN boards AS b ON b.id = i.board_id
       WHERE b.workspace_id = ${workspaceId} AND i.number = ${Number(key[1])}
         AND upper(berry_issue_identifier(b.workspace_id, i.number)) = ${ref.toUpperCase()}
         AND i.deleted_at IS NULL`;
   if (!row) throw ApiError.notFound('Task');
   return row.id as string;
}

/**
 * The person this run is for, or nobody.
 *
 * `created_by` is a users.id and an agent is not a user, so a project or a task
 * an agent files is filed in the name of whoever asked for the run. Nobody
 * asked for an autopilot's run: the row then claims no author, rather than
 * borrowing the system identity and telling everyone a person did this.
 */
async function requesterOf(context: AgentToolContext): Promise<string | null> {
   const [run] = await context.sql`SELECT requested_by FROM runs WHERE id = ${context.task.runId}`;
   return (run?.requested_by as string | null) ?? null;
}

/**
 * Whether the task this run is working on was delegated to the review gate.
 *
 * Read from the run's own task rather than passed in: the agent does not get to
 * choose, and a run with no task (chat, a completion) inherits nothing.
 */
async function inheritsAutoGate(context: AgentToolContext): Promise<boolean> {
   const [row] = await context.sql`
      SELECT issue.auto_gate
        FROM runs AS run JOIN issues AS issue ON issue.id = run.issue_id
       WHERE run.id = ${context.task.runId}`;
   return Boolean(row?.auto_gate);
}

/**
 * The project of the task this run is working on.
 *
 * A task's project is what gives it a repository: `repositoryForIssue` reaches
 * the repository through `issue_project_links`, so a task with no project has no
 * code to work on. An agent filing follow-up work almost never names the project
 * — it is working inside one — and the task it filed then arrived with no
 * repository at all, which is exactly what an agent blocking itself with "no
 * repository or project resources are attached" was telling us.
 */
export async function inheritedProject(context: AgentToolContext): Promise<string | null> {
   // The task's own project, else the nearest ancestor's. A task filed from a
   // task that was itself filed without one (a decision, a proposal) would
   // otherwise pass "no project" down to everything under it, and code written
   // there has no repository to land in: it stays on the task as files.
   const [row] = await context.sql`
      WITH RECURSIVE lineage AS (
         SELECT issue.id, issue.parent_id, 0 AS depth
           FROM runs AS run JOIN issues AS issue ON issue.id = run.issue_id
          WHERE run.id = ${context.task.runId}
         UNION ALL
         SELECT parent.id, parent.parent_id, lineage.depth + 1
           FROM lineage JOIN issues AS parent ON parent.id = lineage.parent_id
          WHERE lineage.depth < 8
      )
      SELECT link.project_id
        FROM lineage JOIN issue_project_links AS link ON link.issue_id = lineage.id
       ORDER BY lineage.depth
       LIMIT 1`;
   return (row?.project_id as string | null) ?? null;
}

/**
 * The board a task this agent files belongs on.
 *
 * The run's own board when it has one, so work an agent carves out of a task
 * lands beside it; otherwise the workspace's default board, which is what a
 * person's quick-create uses. Every workspace has one (migration 183), so the
 * chat case — a run on no issue at all — has somewhere to put a task.
 */
async function boardOf(context: AgentToolContext): Promise<string> {
   if (context.task.boardId) {
      const [board] = await context.sql`
         SELECT id FROM boards
          WHERE id = ${context.task.boardId} AND workspace_id = ${context.task.workspaceId}`;
      if (board) return board.id as string;
   }
   return defaultBoardId(context.sql, context.task.workspaceId).catch(() => {
      throw ApiError.notFound('Board');
   });
}

async function artifactsOf(context: AgentToolContext, issueId: string = issueOf(context)): Promise<BerryArtifactService> {
   if (!context.storage) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'this deployment has no file storage');
   const [agent] = await context.sql`SELECT name FROM agents WHERE id = ${context.task.agentId}`;
   return new BerryArtifactService({
      sql: context.sql,
      storage: context.storage,
      workspaceId: context.task.workspaceId,
      runId: context.task.runId,
      issueId,
      agentId: context.task.agentId,
      agentName: (agent?.name as string | undefined) ?? 'agent',
      clock: () => new Date(),
      newId: randomUUID,
   });
}

/** A path delete_file and move_file may touch, normalized, or why not. */
export function removablePath(path: string): { path: string } | { error: string } {
   const relative = insideDirectory(artifactPath(path));
   if (relative === null) return { error: `${path} is outside the workspace` };
   const reason = protectedPathReason(relative);
   return reason === null ? { path: relative } : { error: reason };
}

/**
 * The receipt a file tool returns once Berry has stored the file on the task.
 * The artifact id is the proof: the runtime reports a file as saved on the
 * task only when it carries one.
 */
export function savedOnTask(artifact: { id: string; path: string; version: number }) {
   return {
      path: artifact.path,
      version: artifact.version,
      saved: true,
      artifact: { id: artifact.id, path: artifact.path, version: artifact.version },
   };
}

/**
 * An agent of this workspace named by id, role key or exact name (case
 * insensitive), or null. A name two live agents share is refused as ambiguous
 * rather than guessed.
 */
async function agentByRef(context: AgentToolContext, ref: string): Promise<string | null> {
   const rows = await context.sql`
      SELECT id FROM agents
       WHERE workspace_id = ${context.task.workspaceId} AND archived_at IS NULL
         AND (${UUID.test(ref)} AND id::text = ${ref.toLowerCase()}
              OR role_key = ${ref.toLowerCase()}
              OR lower(name) = ${ref.toLowerCase()})
       LIMIT 2`;
   if (rows.length > 1) throw ApiError.badRequest(`more than one agent answers to "${ref}": use its id`);
   return (rows[0]?.id as string | undefined) ?? null;
}

/**
 * Records that `issueId` waits for each of `blockers`, as a person's Relations
 * section would: same workspace only, no loops (the database refuses them), and
 * the same link twice is one link. A dependent sitting in todo with an
 * unfinished blocker is parked as blocked, which is what the release looks for
 * when the last blocker finishes; otherwise it could start early.
 */
async function linkBlockers(
   context: AgentToolContext,
   issueId: string,
   blockers: readonly string[]
): Promise<{ waitingOn: string[] }> {
   const edges = new DependencyRepository(context.sql);
   const createdBy = await requesterOf(context);
   for (const blocker of blockers) {
      try {
         await edges.add({
            workspaceId: context.task.workspaceId,
            issueId,
            dependsOnIssueId: blocker,
            createdBy,
            createdAt: new Date().toISOString(),
         });
      } catch (error) {
         if (error instanceof DependencyCycle) {
            throw new ApiError(409, 'DEPENDENCY_CYCLE', 'That link would make a loop: a task would wait for itself');
         }
         if (error instanceof NotFound) throw ApiError.notFound('Task');
         throw error;
      }
   }
   const waiting = await context.sql<Array<{ identifier: string }>>`
      SELECT berry_issue_identifier(bb.workspace_id, blocker.number) AS identifier
        FROM issue_dependencies AS edge
        JOIN issues AS blocker ON blocker.id = edge.depends_on_issue_id AND blocker.deleted_at IS NULL
        JOIN boards AS bb ON bb.id = blocker.board_id
       WHERE edge.issue_id = ${issueId} AND blocker.status NOT IN ('done', 'cancelled')
       ORDER BY blocker.number`;
   if (waiting.length > 0) {
      const [row] = await context.sql`
         SELECT i.status::text AS status,
                EXISTS (SELECT 1 FROM runs AS r WHERE r.issue_id = i.id AND r.status IN ('queued', 'running')) AS busy
           FROM issues AS i WHERE i.id = ${issueId}`;
      if (row?.status === 'todo' && !row.busy) {
         await context.issues.update({
            issueId,
            patch: { status: 'blocked', descriptionSet: false, dueDateSet: false, assigneeSet: false, projectSet: false },
            actorId: context.task.agentId,
            actorType: 'agent',
         });
      }
   }
   return { waitingOn: waiting.map((row) => row.identifier) };
}

const DEPENDS_ON = z
   .array(z.string().trim().min(1).max(80))
   .min(1)
   .max(20)
   .describe('Tasks this one waits for, by key (ABC-123) or id. It starts only once all of them are done or cancelled.');

/**
 * How much text one fetch hands the model: enough to read, not enough to drown
 * in. Everything a tool returns stays in the conversation and is paid for again
 * on every later step, so a long document is read a slice at a time (`from`)
 * rather than whole: two raw fetches at the old 200,000-character ceiling
 * added about 120k tokens to one Sonnet run's every call.
 */
const MAX_PAGE_TEXT = 12_000;
const MAX_RAW_TEXT = 12_000;

/**
 * `text` from `from`, at most `max` characters, and where the next slice starts
 * when there is more. A page's text says so inline; a file's does not, so a
 * slice written back never carries the marker into the file.
 */
export function textSlice(text: string, from: number, max: number, marker = true): { text: string; nextFrom?: number } {
   const slice = text.slice(from, from + max);
   const end = from + slice.length;
   return end < text.length
      ? { text: marker ? `${slice}\n[truncated: ${text.length - end} more characters; fetch again with from ${end} for the next slice]` : slice, nextFrom: end }
      : { text: slice };
}

export function registerCoreAgentTools(): void {
   if (getAgentTool('read_task')) return;

   registerAgentTool('read_task', {
      description:
         'Read a task: its title, description, status, priority, assignee and project. ' +
         'The task this run is working on, or another one named by `task`.',
      scope: 'task:read',
      inputSchema: z.object({ task: TASK_REF }),
      handler: async (context, input) => {
         const [row] = await context.sql`
            SELECT i.id, i.title, i.description, i.status::text AS status, i.priority::text AS priority,
                   berry_issue_identifier(b.workspace_id, i.number) AS identifier,
                   i.assignee_type::text AS assignee_type,
                   COALESCE(a.name, u.name) AS assignee_name,
                   p.name AS project,
                   COALESCE(i.gitlab_project_path, i.github_repo_full_name) AS repository
              FROM issues AS i JOIN boards AS b ON b.id = i.board_id
              LEFT JOIN agents AS a ON i.assignee_type = 'agent' AND a.id = i.assignee_id
              LEFT JOIN users AS u ON i.assignee_type = 'user' AND u.id = i.assignee_id
              LEFT JOIN issue_project_links AS link ON link.issue_id = i.id
              LEFT JOIN projects AS p ON p.id = link.project_id AND p.deleted_at IS NULL
             WHERE i.id = ${await taskOf(context, input.task)} AND i.deleted_at IS NULL`;
         if (!row) return { found: false };
         return { found: true, ...row };
      },
   });

   registerAgentTool('list_dependencies', {
      description: 'List the tasks a task depends on and the tasks that depend on it (this run\'s task, or `task`).',
      scope: 'task:read',
      inputSchema: z.object({ task: TASK_REF }),
      handler: async (context, input) => {
         const issueId = await taskOf(context, input.task);
         const rows = await context.sql`
            SELECT CASE WHEN edge.issue_id = ${issueId} THEN 'depends_on' ELSE 'blocks' END AS direction,
                   other.title, other.status::text AS status,
                   berry_issue_identifier(ob.workspace_id, other.number) AS identifier
              FROM issue_dependencies AS edge
              JOIN issues AS other
                ON other.id = CASE WHEN edge.issue_id = ${issueId} THEN edge.depends_on_issue_id ELSE edge.issue_id END
               AND other.deleted_at IS NULL
              JOIN boards AS ob ON ob.id = other.board_id
             WHERE edge.issue_id = ${issueId} OR edge.depends_on_issue_id = ${issueId}
             ORDER BY direction, identifier`;
         const ref = (row: Record<string, unknown>) => ({ identifier: row.identifier, title: row.title, status: row.status });
         return {
            dependsOn: rows.filter((row) => row.direction === 'depends_on').map(ref),
            blocks: rows.filter((row) => row.direction === 'blocks').map(ref),
         };
      },
   });

   registerAgentTool('post_comment', {
      description:
         'Post a comment on another task, as yourself. This run\'s task gets one comment, ' +
         'your final message, so a comment here is refused. Use it to hand context to a task you are not working.',
      scope: 'task:write',
      inputSchema: z.object({ body: z.string().min(1).max(20_000), task: TASK_REF }),
      handler: async (context, input) => {
         const issueId = await taskOf(context, input.task);
         if (context.task.issueId && issueId === context.task.issueId) {
            return {
               posted: false,
               reason: 'This task gets one comment, the result of the run. Put it in your final message.',
            };
         }
         const comment = await postRunResult(context.sql, {
            issueId,
            agentId: context.task.agentId,
            text: input.body,
            cut: false,
            occurredAt: new Date().toISOString(),
         });
         return { posted: comment !== null };
      },
   });

   registerAgentTool('set_status', {
      description:
         'Move a task (this run\'s, or another named by `task`) to todo or in progress. ' +
         'Blocked is only for a hold Berry can release: an unfinished dependency, a pending escalation, or an open child. ' +
         'A busy port, a failed check or missing local evidence is not a hold — finish the run. ' +
         'Do not move it to in review: Berry merges the repository\'s default branch into the task branch when the run delivers, and moves the task to review after that merge. ' +
         'Never done or cancelled: a person always makes the final release decision.',
      scope: 'task:write',
      inputSchema: z.object({ status: z.enum(AGENT_STATUSES), task: TASK_REF }),
      handler: async (context, input) => {
         const issueId = await taskOf(context, input.task);
         // Review waits on the default branch being in the task branch. The
         // run's delivery merges it, and success is what moves the task.
         if (input.status === 'in_review') {
            throw new ApiError(
               409,
               'INVALID_STATE_TRANSITION',
               'The default branch is merged into this branch when the run finishes, and the task moves to review after that. Finish the run instead of moving it to review.'
            );
         }
         if (input.status === 'blocked' && !(await issueHasOpenHold(context.sql, issueId))) {
            throw new ApiError(
               409,
               'INVALID_STATE_TRANSITION',
               'Blocked is waiting on another task, a decision, or a person. Link what you need, escalate, or finish the run. A local problem is not a hold.'
            );
         }
         const move = (status: (typeof AGENT_STATUSES)[number]) =>
            context.issues.update({
               issueId,
               patch: { status, descriptionSet: false, dueDateSet: false, assigneeSet: false, projectSet: false },
               actorId: context.task.agentId,
               actorType: 'agent',
            });
         try {
            // A run never moves its task out of `todo` by itself, so an agent
            // finishing work asks for `todo → in_review`, which is not a legal
            // step. The agent is plainly working on it: pass through
            // `in_progress` rather than refuse a move a person would make.
            const [row] = await context.sql`SELECT status::text AS status FROM issues WHERE id = ${issueId}`;
            const current = row?.status as string | undefined;
            if (
               current !== undefined &&
               !canTransition(current, input.status) &&
               canTransition(current, 'in_progress') &&
               canTransition('in_progress', input.status)
            ) {
               await move('in_progress');
            }
            await move(input.status);
         } catch (error) {
            // A refused move is the agent's to handle, not a server fault.
            if (error instanceof InvalidTransition) {
               throw new ApiError(409, 'INVALID_STATE_TRANSITION', `Cannot move this task from "${error.from}" to "${error.to}".`, {
                  from: error.from,
                  to: error.to,
               });
            }
            throw error;
         }
         return { status: input.status };
      },
   });

   // Another task's files are readable, never writable: a spec written on the
   // parent or on the task this one waits for is the input to this one, and
   // an agent that could see only its own task reported the spec missing and
   // filed a task to recover it.
   registerAgentTool('list_files', {
      description:
         'List the files saved on a task, including work other agents saved. Defaults to this task; name the parent or a task this one depends on to read its spec.',
      scope: 'task:read',
      inputSchema: z.object({ task: TASK_REF }),
      handler: async (context, input) => ({
         files: await (await artifactsOf(context, await taskOf(context, input.task))).listArtifactKeys(),
      }),
   });

   registerAgentTool('read_file', {
      description:
         'Read a file saved on a task, by path. Defaults to this task. A long file comes a slice at a time: when ' +
         'the result has `nextFrom`, read again with `from` set to it, only if you need the rest.',
      scope: 'task:read',
      inputSchema: z.object({
         path: artifactPathSchema,
         version: z.number().int().min(0).optional(),
         task: TASK_REF,
         from: z.number().int().min(0).default(0).describe('Where to start reading, from a previous `nextFrom`.'),
      }),
      handler: async (context, input) => {
         const part = await (await artifactsOf(context, await taskOf(context, input.task))).loadArtifact({
            filename: input.path,
            ...(input.version === undefined ? {} : { version: input.version }),
         });
         if (!part?.inlineData?.data) return { path: input.path, found: false };
         const bytes = Buffer.from(part.inlineData.data, 'base64');
         const { text, nextFrom } = textSlice(bytes.toString('utf8'), input.from, MAX_READ_CHARS, false);
         return {
            path: input.path,
            found: true,
            contentType: part.inlineData.mimeType,
            sizeBytes: bytes.byteLength,
            truncated: nextFrom !== undefined,
            content: text,
            ...(nextFrom === undefined ? {} : { nextFrom }),
         };
      },
   });

   registerAgentTool('write_file', {
      description:
         "Write a text file at a relative path such as 'src/maze.ts' or 'docs/brief.md'. With a workspace it is written " +
         'into the checkout, where the next command sees it. The result says what keeps it: the commit Berry makes when ' +
         'the run ends, or, when the run commits nothing, the task, where it is saved as an attachment and the result ' +
         'carries its artifact id.',
      scope: 'task:write',
      inputSchema: z.object({ path: artifactPathSchema, content: z.string() }),
      handler: async (context, input) => {
         const artifact = await (await artifactsOf(context)).saveArtifactReceipt({
            filename: input.path,
            artifact: { text: input.content },
         });
         return savedOnTask(artifact);
      },
   });

   registerAgentTool('edit_file', {
      description:
         'Replace one exact span of a text file saved on this task. Pass `old` as the text to replace, ' +
         'including spaces and line breaks, matching once, and `new` as what replaces it. ' +
         'A file in the checkout is edited there. Use write_file to create a file or replace it entirely.',
      scope: 'task:write',
      inputSchema: z.object({
         path: artifactPathSchema,
         old: z.string().describe('The exact text to replace. It must appear once.'),
         new: z.string().describe('The text that replaces `old`.'),
      }),
      handler: async (context, input) => {
         const artifacts = await artifactsOf(context);
         const part = await artifacts.loadArtifact({ filename: input.path });
         if (!part?.inlineData?.data) return { path: input.path, found: false };
         const edited = applyFileEdit(Buffer.from(part.inlineData.data, 'base64').toString('utf8'), input.old, input.new);
         if ('error' in edited) return { path: input.path, found: true, error: edited.error };
         const artifact = await artifacts.saveArtifactReceipt({
            filename: input.path,
            artifact: { text: edited.content },
         });
         return savedOnTask(artifact);
      },
   });

   registerAgentTool('delete_file', {
      description:
         'Delete a file saved on this task, by path. A file in the checkout is removed there, and the removal is part of ' +
         'what the run delivers. Nothing inside .git or under .handoffs/ can be deleted.',
      scope: 'task:write',
      inputSchema: z.object({ path: artifactPathSchema }),
      handler: async (context, input) => {
         const path = removablePath(input.path);
         if ('error' in path) return { path: input.path, error: path.error };
         const removed = await (await artifactsOf(context)).deleteFromTask(path.path);
         return removed === 0 ? { path: path.path, found: false } : { path: path.path, deleted: true };
      },
   });

   registerAgentTool('move_file', {
      description:
         'Move or rename a file saved on this task, from `from` to `to`. A file in the checkout is moved there. ' +
         'The destination must not exist yet. Nothing inside .git or under .handoffs/ can be moved, or moved there.',
      scope: 'task:write',
      inputSchema: z.object({ from: artifactPathSchema, to: artifactPathSchema }),
      handler: async (context, input) => {
         const from = removablePath(input.from);
         if ('error' in from) return { from: input.from, to: input.to, error: from.error };
         const to = removablePath(input.to);
         if ('error' in to) return { from: input.from, to: input.to, error: to.error };
         if (from.path === to.path) return { from: from.path, to: to.path, error: 'from and to are the same path' };
         const artifacts = await artifactsOf(context);
         const part = await artifacts.loadArtifact({ filename: from.path });
         if (!part?.inlineData?.data) return { from: from.path, to: to.path, found: false };
         if (await artifacts.loadArtifact({ filename: to.path })) {
            return { from: from.path, to: to.path, error: `${to.path} already exists` };
         }
         const artifact = await artifacts.saveArtifactReceipt({ filename: to.path, artifact: part });
         await artifacts.deleteFromTask(from.path);
         return { from: from.path, ...savedOnTask(artifact), moved: true };
      },
   });

   registerAgentTool('attach_file', {
      description:
         "Attach a binary file (base64) to this task, at a relative path such as 'renders/clip.mp4'. " +
         'Only where you have no workspace: a file in your workspace goes on the task with collect_file, by path.',
      scope: 'task:write',
      inputSchema: z.object({
         path: artifactPathSchema,
         base64: z.string().max(Math.ceil((MAX_ATTACH_BYTES * 4) / 3) + 4),
         contentType: z.string().optional(),
      }),
      handler: async (context, input) => {
         const artifact = await (await artifactsOf(context)).saveArtifactReceipt({
            filename: input.path,
            artifact: {
               inlineData: {
                  data: input.base64,
                  ...(input.contentType ? { mimeType: input.contentType } : {}),
               },
            },
         });
         return { ...savedOnTask(artifact), sizeBytes: Buffer.from(input.base64, 'base64').byteLength };
      },
   });

   registerAgentTool('read_project_resources', {
      description:
         'Read the project this task belongs to: its name and description, and the repository this task is worked in.',
      scope: 'task:read',
      inputSchema: z.object({}),
      handler: async (context) => {
         // The task's own repository when it names one (migration 262), the
         // project's default otherwise: the repository the run checked out.
         const rows = await context.sql`
            SELECT p.name, p.description, p.status,
                   CASE WHEN i.github_repo_id IS NULL AND i.gitlab_project_id IS NULL
                        THEN COALESCE(p.gitlab_project_path, p.github_repo_full_name)
                        ELSE COALESCE(i.gitlab_project_path, i.github_repo_full_name) END AS repository
              FROM issue_project_links AS link
              JOIN projects AS p ON p.id = link.project_id AND p.deleted_at IS NULL
              JOIN issues AS i ON i.id = link.issue_id
             WHERE link.issue_id = ${issueOf(context)} AND p.workspace_id = ${context.task.workspaceId}`;
         return { projects: rows.map((row) => ({ ...row })) };
      },
   });

   registerAgentTool('create_project', {
      description:
         'Create a project in this workspace: the container tasks are filed under. ' +
         'Use it when someone asks for a project, rather than describing one you did not create.',
      scope: 'task:write',
      inputSchema: z.object({
         name: z.string().trim().min(1).max(200),
         description: z.string().max(20_000).optional(),
      }),
      handler: async (context, input) => {
         // The agent's own workspace, from the task token — never an id the
         // model supplies, so a project cannot be filed in somebody else's.
         const project = await context.projects.create({
            workspaceId: context.task.workspaceId,
            name: input.name,
            description: input.description ?? null,
            status: 'planned',
            priority: 'none',
            startDate: null,
            targetDate: null,
            githubRepoId: null,
            githubRepoFullName: null,
            createdBy: await requesterOf(context),
         });
         return { id: project.id, name: project.name, status: project.status };
      },
   });

   registerAgentTool('create_task', {
      description:
         "Create a task on this workspace's board, optionally in a project or under a parent task. " +
         'Use it when someone asks for work to be tracked, rather than saying you filed something you did not.',
      scope: 'task:write',
      inputSchema: z.object({
         title: z.string().trim().min(1).max(500),
         description: z.string().max(20_000).optional(),
         projectId: z.uuid().optional(),
         parentId: z.uuid().optional(),
         status: z.enum(AGENT_STATUSES).optional(),
         dependsOn: DEPENDS_ON.optional(),
      }),
      handler: async (context, input) => {
         const workspaceId = context.task.workspaceId;
         // A project or a parent from another workspace is not refused, it is
         // not found: answering differently would confirm that an id the agent
         // cannot use exists. Both are checked before the task is created, so a
         // refusal leaves nothing behind.
         if (input.projectId) {
            const [project] = await context.sql`
               SELECT id FROM projects
                WHERE id = ${input.projectId} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
            if (!project) throw ApiError.notFound('Project');
         }
         if (input.parentId) {
            const [parent] = await context.sql`
               SELECT issue.id FROM issues AS issue
                 JOIN boards AS board ON board.id = issue.board_id
                WHERE issue.id = ${input.parentId} AND board.workspace_id = ${workspaceId}
                  AND issue.deleted_at IS NULL`;
            if (!parent) throw ApiError.notFound('Task');
         }

         // Prerequisites resolve before anything is written, so a bad key
         // leaves no half-made task behind.
         const blockers = [];
         for (const ref of input.dependsOn ?? []) blockers.push(await taskOf(context, ref));

         const boardId = await boardOf(context);
         const createdBy = await requesterOf(context);
         // Work filed while doing delegated work is delegated too. Without this
         // the loop leaks: an agent under AutoGate files the follow-up it needs,
         // the follow-up carries no flag, and the review gate hands it to the
         // person who had already said once that it should not come to them.
         const { issue } = await context.issues.create({
            boardId,
            title: input.title,
            description: input.description ?? null,
            status: input.status ?? 'backlog',
            priority: 'none',
            sortOrder: 0,
            dueDate: null,
            assignee: null,
            // The agent's choice first, then the project it is already working
            // in. Without the fallback, follow-up work lands with no project and
            // therefore no repository, and the next agent on it has nothing to
            // read — it can only block.
            project: input.projectId ?? (await inheritedProject(context)),
            createdBy,
            autoGate: await inheritsAutoGate(context),
         });
         if (input.parentId) {
            await setParent(context.sql, { workspaceId, issueId: issue.id, parentId: input.parentId, stage: null });
         }
         const { waitingOn } = blockers.length > 0 ? await linkBlockers(context, issue.id, blockers) : { waitingOn: [] };
         return {
            waitingOn,
            id: issue.id,
            identifier: issue.identifier,
            title: issue.title,
            status: issue.status,
            boardId,
            projectId: input.projectId ?? null,
            parentId: input.parentId ?? null,
         };
      },
   });

   registerAgentTool('link_tasks', {
      description:
         'Record that a task waits for other tasks (its prerequisites), like a person\'s Relations section. ' +
         'A task that waits starts only when every prerequisite is done or cancelled; with an agent assigned it ' +
         'then starts by itself. Loops are refused. `remove: true` deletes the links instead.',
      scope: 'task:write',
      inputSchema: z.object({
         task: z.string().trim().min(1).max(80).describe('The task that waits: a key like L42-344, or a task id.'),
         dependsOn: DEPENDS_ON,
         remove: z.boolean().default(false),
      }),
      handler: async (context, input) => {
         const issueId = await taskOf(context, input.task);
         const blockers = [];
         for (const ref of input.dependsOn) blockers.push(await taskOf(context, ref));
         if (input.remove) {
            const edges = new DependencyRepository(context.sql);
            for (const blocker of blockers) {
               await edges.remove(issueId, blocker).catch((error: unknown) => {
                  if (!(error instanceof NotFound)) throw error;
               });
            }
            return { removed: blockers.length };
         }
         return await linkBlockers(context, issueId, blockers);
      },
   });

   registerAgentTool('list_agents', {
      description:
         'List the agents in this workspace: id, name, role and whether each is working now. ' +
         'Use the id (or role key) with mention_agent or assign_task.',
      scope: 'task:read',
      inputSchema: z.object({}),
      handler: async (context) => {
         const rows = await context.sql`
            SELECT a.id::text AS id, a.name, a.role_key, a.autonomy_level,
                   EXISTS (SELECT 1 FROM runs AS r WHERE r.agent_id = a.id AND r.status = 'running') AS working
              FROM agents AS a
             WHERE a.workspace_id = ${context.task.workspaceId} AND a.archived_at IS NULL
             ORDER BY a.role_key NULLS LAST, a.name`;
         return {
            agents: rows.map((row) => ({
               id: row.id,
               name: row.name,
               roleKey: row.role_key,
               autonomyLevel: row.autonomy_level,
               working: row.working,
               self: row.id === context.task.agentId,
            })),
         };
      },
   });

   const LIST_LIMIT = 80;
   const OPEN_TASK_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'] as const;

   registerAgentTool('list_tasks', {
      description:
         'List tasks in this workspace: key, title, status, priority, assignee and project. ' +
         'Defaults to open work (not done or cancelled). Use read_task with a key for the full task.',
      scope: 'task:read',
      inputSchema: z.object({
         status: z
            .enum(['open', 'all', 'backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'])
            .default('open')
            .describe('open is everything except done and cancelled.'),
         query: z.string().trim().max(200).optional().describe('Match a title or a task key like ABC-123.'),
      }),
      handler: async (context, input) => {
         const statuses =
            input.status === 'all' ? null : input.status === 'open' ? [...OPEN_TASK_STATUSES] : [input.status];
         const needle = input.query ? `%${input.query.replace(/[%_\\]/g, '\\$&')}%` : null;
         const rows = await context.sql`
            SELECT berry_issue_identifier(b.workspace_id, i.number) AS identifier,
                   i.title, i.status::text AS status, i.priority::text AS priority,
                   i.assignee_type::text AS assignee_type,
                   COALESCE(a.name, u.name) AS assignee_name,
                   p.name AS project
              FROM issues AS i
              JOIN boards AS b ON b.id = i.board_id
              LEFT JOIN agents AS a ON i.assignee_type = 'agent' AND a.id = i.assignee_id
              LEFT JOIN users AS u ON i.assignee_type = 'user' AND u.id = i.assignee_id
              LEFT JOIN issue_project_links AS link ON link.issue_id = i.id
              LEFT JOIN projects AS p ON p.id = link.project_id AND p.deleted_at IS NULL
             WHERE b.workspace_id = ${context.task.workspaceId}
               AND i.deleted_at IS NULL
               AND (COALESCE(cardinality(${statuses}::text[]), 0) = 0 OR i.status::text = ANY(${statuses}::text[]))
               AND (NOT ${needle !== null}::boolean OR (
                    i.title ILIKE ${needle}::text ESCAPE E'\\\\' OR
                    berry_issue_identifier(b.workspace_id, i.number) ILIKE ${needle}::text ESCAPE E'\\\\'))
             ORDER BY i.updated_at DESC, i.id DESC
             LIMIT ${LIST_LIMIT + 1}`;
         const truncated = rows.length > LIST_LIMIT;
         const page = truncated ? rows.slice(0, LIST_LIMIT) : rows;
         return {
            tasks: page.map((row) => ({
               identifier: row.identifier,
               title: row.title,
               status: row.status,
               priority: row.priority,
               assigneeType: row.assignee_type,
               assigneeName: row.assignee_name,
               project: row.project,
            })),
            truncated,
         };
      },
   });

   registerAgentTool('list_milestones', {
      description:
         'List project milestones: id, title, target date, sort order, status and project. ' +
         'Pass projectId to list one project in delivery order. Defaults to milestones that are not finished.',
      scope: 'task:read',
      inputSchema: z.object({
         projectId: z.uuid().optional(),
         status: z.enum(['open', 'all']).default('open').describe('open excludes completed and cancelled.'),
      }),
      handler: async (context, input) => {
         const rows = await context.sql`
            SELECT g.id::text AS id, g.title, g.status, g.target_date::text AS target_date,
                   g.sort_order, p.name AS project, g.project_id::text AS project_id
              FROM milestones AS g
              LEFT JOIN projects AS p ON p.id = g.project_id AND p.deleted_at IS NULL
             WHERE g.workspace_id = ${context.task.workspaceId}
               AND g.deleted_at IS NULL
               AND (${input.projectId ?? null}::uuid IS NULL OR g.project_id = ${input.projectId ?? null}::uuid)
               AND (${input.status === 'all'} OR g.status NOT IN ('completed', 'cancelled'))
             ORDER BY
               CASE WHEN ${input.projectId ?? null}::uuid IS NULL THEN g.updated_at END DESC NULLS LAST,
               g.sort_order ASC, g.id ASC
             LIMIT ${LIST_LIMIT + 1}`;
         const truncated = rows.length > LIST_LIMIT;
         const page = truncated ? rows.slice(0, LIST_LIMIT) : rows;
         return {
            milestones: page.map((row) => ({
               id: row.id,
               title: row.title,
               status: row.status,
               targetDate: row.target_date,
               sortOrder: Number(row.sort_order),
               projectId: row.project_id,
               project: row.project,
            })),
            truncated,
         };
      },
   });

   // The knowledge base (migration 264): read-only for agents. People write
   // the pages; a run looks up conventions, specs and decisions there.
   registerAgentTool('search_knowledge', {
      description:
        "Search this workspace's knowledge base: pages whose title or text contains `query`, " +
        'title matches first, each with an excerpt. Read one in full with read_knowledge_page.',
      scope: 'task:read',
      inputSchema: z.object({ query: z.string().trim().min(1).max(200) }),
      handler: async (context, input) => {
         const hits = await new KnowledgeRepository(context.sql).search(context.task.workspaceId, input.query, 20);
         return { pages: hits.map(({ id, title, excerpt, updatedAt }) => ({ id, title, excerpt, updatedAt })) };
      },
   });

   registerAgentTool('read_knowledge_page', {
      description:
         "Read one page of this workspace's knowledge base by id (from search_knowledge): its title, " +
         'markdown body and the titles of the pages directly under it.',
      scope: 'task:read',
      inputSchema: z.object({ id: z.string().regex(UUID, 'id must be a page id') }),
      handler: async (context, input) => {
         const knowledge = new KnowledgeRepository(context.sql);
         const page = await knowledge.get(context.task.workspaceId, input.id.toLowerCase()).catch((error: unknown) => {
            if (error instanceof NotFound) throw ApiError.notFound('Knowledge page');
            throw error;
         });
         const children = (await knowledge.tree(context.task.workspaceId))
            .filter((entry) => entry.parentId === page.id)
            .map(({ id, title }) => ({ id, title }));
         return { id: page.id, title: page.title, body: page.body, updatedAt: page.updatedAt, children };
      },
   });

   registerAgentTool('list_projects', {
      description: 'List projects in this workspace: id, name, status, priority and repository.',
      scope: 'task:read',
      inputSchema: z.object({}),
      handler: async (context) => {
         const rows = await context.sql`
            SELECT id::text AS id, name, status, priority,
                   COALESCE(gitlab_project_path, github_repo_full_name) AS repository
              FROM projects
             WHERE workspace_id = ${context.task.workspaceId} AND deleted_at IS NULL
             ORDER BY updated_at DESC, id DESC
             LIMIT ${LIST_LIMIT + 1}`;
         const truncated = rows.length > LIST_LIMIT;
         const page = truncated ? rows.slice(0, LIST_LIMIT) : rows;
         return {
            projects: page.map((row) => ({
               id: row.id,
               name: row.name,
               status: row.status,
               priority: row.priority,
               repository: row.repository,
            })),
            truncated,
         };
      },
   });

   registerAgentTool('fetch_url', {
      description:
         'Read a public web page (one GET, http or https). Returns its title, description, headings, links, ' +
         "stylesheet URLs and readable text; `mode: 'raw'` returns the body as text instead (for a stylesheet or " +
         'JSON). Long text comes a slice at a time: when the result has `nextFrom`, fetch again with `from` set to ' +
         'it, only if you need the rest. Private and internal addresses are refused.',
      scope: 'task:read',
      inputSchema: z.object({
         url: z.string().trim().min(1).max(2048),
         mode: z.enum(['readable', 'raw']).default('readable'),
         from: z.number().int().min(0).default(0).describe('Where to start reading the text, from a previous `nextFrom`.'),
      }),
      handler: async (context, input) => {
         let page;
         try {
            page = await fetchPublicUrl(input.url, context.fetchLimits ?? DEFAULT_FETCH_LIMITS);
         } catch (error) {
            if (error instanceof FetchRefused) {
               const status = error.code === 'FETCH_FAILED' ? 502 : 422;
               throw new ApiError(status, error.code, error.message);
            }
            throw error;
         }
         const base = { url: page.url, status: page.status, contentType: page.contentType, truncated: page.truncated };
         if (!isTextual(page.contentType)) {
            return { ...base, bytes: page.body.length, note: 'Not a text document; nothing to read.' };
         }
         const text = page.body.toString('utf8');
         const html = /html/i.test(page.contentType) || /^\s*<(!doctype html|html)/i.test(text);
         if (input.mode === 'readable' && html) {
            const readable = readableHtml(text, page.url, Number.POSITIVE_INFINITY);
            // The page's outline once, with its first slice; a later slice is only more text.
            if (input.from > 0) return { ...base, ...textSlice(readable.text, input.from, MAX_PAGE_TEXT) };
            return { ...base, ...readable, ...textSlice(readable.text, 0, MAX_PAGE_TEXT) };
         }
         return { ...base, ...textSlice(text, input.from, MAX_RAW_TEXT) };
      },
   });

   registerAgentTool('link_project_repository', {
      description:
         'Link a GitHub repository (owner/name) to a project in this workspace, so its tasks build there. ' +
         'Only a repository Berry\'s GitHub access can already see; the same check a person\'s picker uses.',
      scope: 'task:write',
      inputSchema: z.object({
         project: z.string().trim().min(1).max(200).describe('The project id, or its exact name.'),
         repository: z
            .string()
            .trim()
            .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, 'owner/name'),
      }),
      handler: async (context, input) => {
         if (!context.repositories) {
            throw new ApiError(412, 'INTEGRATIONS_NOT_CONFIGURED', 'This deployment cannot resolve GitHub repositories.');
         }
         const rows = await context.sql`
            SELECT id FROM projects
             WHERE workspace_id = ${context.task.workspaceId} AND deleted_at IS NULL
               AND (${UUID.test(input.project)} AND id::text = ${input.project.toLowerCase()}
                    OR lower(name) = ${input.project.toLowerCase()})
             LIMIT 2`;
         if (rows.length > 1) throw ApiError.badRequest(`more than one project is named "${input.project}": use its id`);
         const projectId = rows[0]?.id as string | undefined;
         if (!projectId) throw ApiError.notFound('Project');
         // Resolved through the workspace's GitHub credential before the write,
         // so the stored id/name pair always agrees and names a repository
         // Berry can actually reach.
         const resolved = await context.repositories.resolve(
            context.task.workspaceId,
            input.repository,
            await requesterOf(context)
         );
         await context.repositories.link(context.task.workspaceId, projectId, resolved);
         return { projectId, repository: resolved.githubRepoFullName };
      },
   });

   registerAgentTool('mention_agent', {
      description:
         'Ask another agent in this workspace to work on a task, with a message: this run\'s task, or another ' +
         'named by `task`. Name the agent by id, role key or exact name (see list_agents).',
      scope: 'task:write',
      inputSchema: z.object({
         agentId: z.string().trim().min(1).max(200).describe('An agent id, a role key like business-analyst, or its exact name.'),
         message: z.string().min(1).max(20_000),
         task: TASK_REF,
      }),
      handler: async (context, input) => {
         const agent = await agentByRef(context, input.agentId);
         if (!agent) throw ApiError.notFound('Agent');
         input = { ...input, agentId: agent };
         if (input.agentId === context.task.agentId) throw ApiError.badRequest('An agent cannot hand work to itself');
         const [caller, target] = await Promise.all([
            callerContract(context.sql, context.task.agentId), callerContract(context.sql, input.agentId),
         ]);
         if ((caller || target) && (!caller || !target || !canDelegate(caller, target))) {
            throw new ApiError(403, 'DELEGATION_NOT_ALLOWED', 'These roles cannot hand work to each other');
         }
         const issueId = await taskOf(context, input.task);
         const comment = {
            issueId,
            agentId: context.task.agentId,
            text: input.message,
            cut: false,
            occurredAt: new Date().toISOString(),
         };
         if (issueId === context.task.issueId) {
            // This run's own task: the handoff waits for this run to end, or the
            // two would work the same task at once.
            const handoffId = await scheduleMention(context.sql, context.task.runId, input.agentId, input.message);
            await postRunResult(context.sql, comment);
            return { mentioned: input.agentId, queued: true, handoffId };
         }
         // Another task: nothing of this run's is on it, so it can start now.
         await postRunResult(context.sql, comment);
         const requestedBy = await requesterOf(context);
         try {
            const { runId } = await enqueueTask(context.sql, {
               workspaceId: context.task.workspaceId,
               agentId: input.agentId,
               issueId,
               kind: 'agent',
               source: 'mention',
               prompt: input.message,
               origin: { runId: context.task.runId },
               ...(requestedBy ? { requestedBy } : {}),
            });
            return { mentioned: input.agentId, queued: true, runId };
         } catch (error) {
            if (error instanceof ActiveRunExists) {
               // The message is on the task as a comment; the agent working it reads it.
               return { mentioned: input.agentId, queued: false, reason: 'that task already has a run in progress' };
            }
            throw error;
         }
      },
   });
}
