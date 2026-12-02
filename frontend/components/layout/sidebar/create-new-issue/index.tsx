'use client';

import { BerryMark } from '@/components/brand/berry-mark';
import { TiptapAiEditor } from '@/components/common/editor/tiptap-ai-editor';
import { useRunConfirm } from '@/components/common/issues/run-confirm-dialog';
import { PriorityPicker } from '@/components/common/pickers/priority-picker';
import { StatusPicker, type StatusOption } from '@/components/common/pickers/status-picker';
import { ProjectDateSelector } from '@/components/common/projects/create-project/date-selector';
import { Button } from '@/components/ui/button';
import {
   Dialog,
   DialogContent,
   DialogDescription,
   DialogHeader,
   DialogTitle,
   DialogTrigger,
} from '@/components/ui/dialog';
import {
   DropdownMenu,
   DropdownMenuContent,
   DropdownMenuItem,
   DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Issue } from '@/data/issues';
import type { LabelInterface } from '@/data/labels';
import { priorities } from '@/data/priorities';
import { status, type Status } from '@/data/status';
import { BerryApiError } from '@/lib/api';
import { WORKSPACE_NAME } from '@/lib/config';
import { agentToUser } from '@/lib/agents';
import { useAiAvailable } from '@/hooks/use-ai-available';
import { assistEditorText } from '@/lib/editor-ai';
import { setIssueLabels } from '@/lib/issue-labels';
import { setParent } from '@/lib/issue-tracking';
import {
   createBoardIssue,
   describePatchFailure,
   patchBoardIssue,
   rankFromSortOrder,
} from '@/lib/issues';
import { loadWorkspaceLabels } from '@/lib/labels';
import { loadPlugins } from '@/lib/plugins';
import { loadProperties, setIssueProperty, type PropertyDefinition } from '@/lib/properties';
import { useAgentsStore } from '@/store/agents-store';
import { useCreateIssueStore } from '@/store/create-issue-store';
import { useIssuesStore } from '@/store/issues-store';
import { useMembersStore } from '@/store/members-store';
import { useProjectsStore } from '@/store/projects-store';
import { useSessionStore } from '@/store/session-store';
import { useUiPrefsStore } from '@/store/ui-prefs-store';
import { RiEditLine } from '@remixicon/react';
import { format } from 'date-fns';
import { CheckIcon, ChevronRight, Loader2, Plus, Sparkles, TagIcon, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { v4 as uuidv4 } from 'uuid';
import { AssigneeSelector } from './assignee-selector';
import { descriptionWithPlugins, CreatePluginSelect } from './plugin-select';
import { CycleSelector } from './cycle-selector';
import { ProjectSelector } from './project-selector';
import { RepositoryPicker } from '@/components/common/projects/repository-selector';

/** Fixed prompt for the create-task footer: expand the description for clarity. */
const IMPROVE_DESCRIPTION_INSTRUCTION =
   'Expand this task description so a person or agent can understand the goal, constraints, and what done looks like. Improve comprehension and focus. Keep it concrete and actionable. Return Markdown only.';

/**
 * Creating a task: title, description, and whichever properties are worth
 * setting up front. Assigning an agent is what hands the task over, and that
 * assignment is also where a person decides whether the agent starts now.
 *
 * Everything that cannot be set at creation time — labels, custom fields, a
 * parent — is applied immediately afterwards, in that order, and a failure in
 * any of them is reported without pretending the task was not created. It was.
 */

function parseDraftDate(value: string): Date | undefined {
   if (!value) return undefined;
   const parsed = new Date(`${value}T00:00:00`);
   return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function toDraftDate(date?: Date): string {
   return date ? format(date, 'yyyy-MM-dd') : '';
}

/** Statuses a task may be created in. In review and done are later states. */
const CREATABLE_STATUS_IDS = new Set(['backlog', 'to-do', 'in-progress', 'blocked', 'cancelled']);

const CREATE_STATUS_OPTIONS: readonly StatusOption[] = status
   .filter((entry) => CREATABLE_STATUS_IDS.has(entry.id))
   .map((entry) => ({ status: entry, label: entry.name }));

function creatableStatus(draftId: string | null, fallback: Status | null): Status {
   const picked = status.find((entry) => entry.id === draftId);
   if (picked && CREATABLE_STATUS_IDS.has(picked.id)) return picked;
   if (fallback && CREATABLE_STATUS_IDS.has(fallback.id)) return fallback;
   return status.find((entry) => entry.id === 'to-do')!;
}

export function CreateNewIssue() {
   const t = useTranslations('issueDetail.create');
   const tp = useTranslations('issueDetail.properties');
   const { isOpen, context, draft, openModal, closeModal, setDraft, resetDraft } =
      useCreateIssueStore();
   const { addIssue, updateIssue, getAllIssues, filterByStatus, filterByPriority } =
      useIssuesStore();
   const boardId = useSessionStore((state) => state.boardId);
   const workspaceId = useSessionStore((state) => state.workspace?.id ?? '');
   const workspaceName = useSessionStore((state) => state.workspace?.name) ?? WORKSPACE_NAME;
   const runConfirm = useRunConfirm();

   // Preferences → Tasks decides which of these selectors are worth the
   // room. A hidden one is not a missing value: the form still carries its
   // default and still sends it, so the task is created exactly as before.
   const createFields = useUiPrefsStore((state) => state.createFields);
   const [pending, setPending] = useState(false);
   const [improving, setImproving] = useState(false);
   const [labels, setLabels] = useState<LabelInterface[]>([]);
   const [definitions, setDefinitions] = useState<PropertyDefinition[]>([]);
   const [revealedFields, setRevealedFields] = useState<string[]>([]);

   // In review and done mean work already happened, so the server refuses
   // them as a task's first status. A draft saved with one of those would
   // otherwise fail every create.
   const uiStatus = creatableStatus(draft.statusId, context.defaultStatus);
   const uiPriority =
      priorities.find((entry) => entry.id === draft.priorityId) ??
      priorities.find((entry) => entry.id === 'no-priority')!;
   const projects = useProjectsStore((state) => state.projects);
   const members = useMembersStore((state) => state.members);
   const agents = useAgentsStore((state) => state.agents);
   const selectedProject =
      projects.find((project) => project.id === (draft.projectId ?? context.projectId)) ??
      undefined;
   const startDate = parseDraftDate(draft.startDate);
   const dueDate = parseDraftDate(draft.targetDate);
   // The task's own repository. Unpicked, the task takes its project's
   // default on the server, so that is what the picker shows meanwhile.
   const [repository, setRepository] = useState<{
      provider: 'github' | 'gitlab';
      fullName: string;
   } | null>(null);
   useEffect(() => {
      if (!isOpen) setRepository(null);
   }, [isOpen]);
   const projectRepository = selectedProject?.gitlabRepo
      ? { provider: 'gitlab' as const, fullName: selectedProject.gitlabRepo }
      : selectedProject?.githubRepo
        ? { provider: 'github' as const, fullName: selectedProject.githubRepo }
        : null;
   const shownRepository = repository ?? projectRepository;
   const selectedAssignee = useMemo(() => {
      if (!draft.assignee) return null;
      if (draft.assignee.type === 'agent') {
         const agent = agents.find((entry) => entry.id === draft.assignee?.id && !entry.archivedAt);
         return agent ? agentToUser(agent) : null;
      }
      return members.find((member) => member.id === draft.assignee?.id) ?? null;
   }, [agents, draft.assignee, members]);

   useEffect(() => {
      if (!isOpen || !workspaceId) return;
      void loadWorkspaceLabels(workspaceId).then(setLabels);
      void loadProperties(workspaceId)
         .then((loaded) => setDefinitions(loaded.filter((entry) => entry.archivedAt === null)))
         .catch(() => setDefinitions([]));
      // Each open is a new attempt for custom fields; title/description may stay.
      setRevealedFields([]);
      setDraft({ properties: {} });
   }, [isOpen, workspaceId, setDraft]);

   const shownFields = useMemo(
      () =>
         definitions.filter(
            (definition) =>
               revealedFields.includes(definition.id) ||
               (draft.properties[definition.id] !== undefined &&
                  draft.properties[definition.id] !== null &&
                  draft.properties[definition.id] !== '')
         ),
      [definitions, revealedFields, draft.properties]
   );

   const addableFields = useMemo(
      () =>
         definitions.filter(
            (definition) => !shownFields.some((entry) => entry.id === definition.id)
         ),
      [definitions, shownFields]
   );

   const localIssue = useCallback(
      (created: Issue): Issue => {
         const sortOrder = (getAllIssues().length + 1) * 1000;
         return {
            ...created,
            id: created.id || uuidv4(),
            rank: created.rank || rankFromSortOrder(sortOrder),
         };
      },
      [getAllIssues]
   );

   /** Everything that can only be done once the task has an id. */
   const applyExtras = async (created: Issue) => {
      const labelIds = draft.labelIds.filter((id) => labels.some((label) => label.id === id));
      if (labelIds.length > 0) {
         await setIssueLabels(created.identifier, labelIds).catch(() => toast.error(t('failed')));
      }
      if (draft.cycleId) {
         const cycleId = draft.cycleId;
         await patchBoardIssue(created.id, { cycleId })
            .then(() => updateIssue(created.id, { cycleId }))
            .catch((cause: unknown) => toast.error(describePatchFailure(cause) || t('failed')));
      }
      for (const [propertyId, value] of Object.entries(draft.properties)) {
         if (value === null || value === '' || value === undefined) continue;
         await setIssueProperty(created.identifier, propertyId, value).catch(() => undefined);
      }
      if (context.parentRef) {
         await setParent(created.identifier, context.parentRef, null).catch(() =>
            toast.error(t('failed'))
         );
      }
   };

   const finish = () => {
      setRevealedFields([]);
      resetDraft();
      closeModal();
   };

   const improveDescription = async () => {
      const source = draft.description.trim();
      if (!source) {
         toast.error(t('improveEmpty'));
         return;
      }
      if (improving || pending) return;
      setImproving(true);
      try {
         const rewritten = await assistEditorText({
            text: source,
            instruction: IMPROVE_DESCRIPTION_INSTRUCTION,
         });
         setDraft({ description: rewritten });
      } catch (error) {
         toast.error(error instanceof BerryApiError ? error.message : t('improveFailed'));
      } finally {
         setImproving(false);
      }
   };

   const create = async () => {
      const title = draft.title.trim();
      if (!title) {
         toast.error(t('titleRequired'));
         return;
      }
      const assignee = selectedAssignee
         ? {
              type:
                 selectedAssignee.role === 'Application' ? ('agent' as const) : ('user' as const),
              id: selectedAssignee.id,
              name: selectedAssignee.name,
           }
         : null;
      if (!boardId) {
         toast.error('Board is not ready');
         return;
      }
      const projectId = selectedProject?.id;
      const willStart = assignee?.type === 'agent';

      // Handing work to an agent is two decisions: assign, and start. Asked
      // once, here, rather than assumed.
      let startNow = true;
      if (willStart) {
         const answer = await runConfirm.ask({
            target: {
               kind: 'agent',
               name: assignee?.name ?? '',
            },
         });
         if (answer === null) return;
         startNow = answer;
      }

      setPending(true);
      try {
         let description = draft.description.trim();
         if (assignee?.type === 'agent' && draft.pluginIds.length > 0) {
            const installed = (await loadPlugins(workspaceId)).filter((plugin) => plugin.enabled);
            description = descriptionWithPlugins(draft.description, installed, draft.pluginIds);
         }
         const created = await createBoardIssue({
            boardId,
            title,
            description: description || undefined,
            // Not starting means the task waits in the backlog, which is the
            // one state an assigned agent is never dispatched from. Starting
            // means the opposite: an agent-assigned task outside the backlog
            // is picked up by dispatch as soon as it exists.
            statusId: willStart && !startNow ? 'backlog' : uiStatus.id,
            priorityId: uiPriority.id,
            assignee: assignee ? { type: assignee.type, id: assignee.id } : undefined,
            projectId,
            startDate: draft.startDate || undefined,
            dueDate: draft.targetDate || undefined,
            ...(repository ? { repository } : {}),
         });

         addIssue(localIssue(created));
         await applyExtras(created);
         if (assignee?.type === 'agent') {
            toast.success(
               startNow
                  ? t('agentCreated', { name: assignee.name })
                  : t('agentAssigned', { name: assignee.name })
            );
         } else {
            toast.success(t('created'));
         }
         finish();
      } catch (error) {
         toast.error(error instanceof BerryApiError ? describePatchFailure(error) : t('failed'));
      } finally {
         setPending(false);
      }
   };

   const toggleLabel = (labelId: string) =>
      setDraft({
         labelIds: draft.labelIds.includes(labelId)
            ? draft.labelIds.filter((id) => id !== labelId)
            : [...draft.labelIds, labelId],
      });

   // Improve calls a model; with no AI provider connected it is not offered.
   const aiAvailable = useAiAvailable();
   const improveDisabled = pending || improving || draft.description.trim() === '';

   return (
      <Dialog open={isOpen} onOpenChange={(value) => (value ? openModal() : closeModal())}>
         <DialogTrigger asChild>
            <Button
               className="size-8 shrink-0"
               variant="secondary"
               size="icon"
               aria-label={t('title')}
            >
               <RiEditLine />
            </Button>
         </DialogTrigger>
         <DialogContent
            showCloseButton={false}
            className="top-[10vh] w-full translate-y-0 p-0 shadow-xl sm:max-w-[880px]"
         >
            <DialogHeader className="px-4 pt-4 pb-0">
               <DialogTitle className="sr-only">{t('title')}</DialogTitle>
               <DialogDescription className="sr-only">
                  {t('descriptionPlaceholder')}
               </DialogDescription>
               <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                     <BerryMark size="sm" />
                     <span className="truncate font-medium text-foreground">{workspaceName}</span>
                     <ChevronRight className="size-3.5 shrink-0" aria-hidden />
                     <span className="truncate">{t('title')}</span>
                     {context.parentRef ? (
                        <span className="ml-1 shrink-0 rounded bg-accent px-1.5">
                           {t('parentLocked', { identifier: context.parentRef })}
                        </span>
                     ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                     <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-8 shrink-0"
                        aria-label="Close"
                        onClick={closeModal}
                     >
                        <X className="size-4" />
                     </Button>
                  </div>
               </div>
            </DialogHeader>

            <div className="max-h-[52vh] w-full overflow-y-auto px-4 pb-0">
               <Input
                  data-heading="h1"
                  data-create-title
                  plain
                  className="h-auto border-none bg-transparent px-0 font-medium text-foreground shadow-none outline-none placeholder:font-normal placeholder:text-placeholder"
                  placeholder={t('titlePlaceholder')}
                  value={draft.title}
                  onChange={(event) => setDraft({ title: event.target.value })}
               />

               <div className="mt-4 flex flex-wrap items-center gap-1.5">
                  {createFields.status ? (
                     <StatusPicker
                        variant="chip"
                        status={uiStatus}
                        options={CREATE_STATUS_OPTIONS}
                        onChange={(next) => setDraft({ statusId: next.id })}
                        countFor={(id) => filterByStatus(id).length}
                     />
                  ) : null}
                  {createFields.priority ? (
                     <PriorityPicker
                        variant="chip"
                        priority={uiPriority}
                        onChange={(next) => setDraft({ priorityId: next.id })}
                        countFor={(id) => filterByPriority(id).length}
                     />
                  ) : null}
                  {createFields.assignee ? (
                     <AssigneeSelector
                        assignee={selectedAssignee}
                        onChange={(next) =>
                           setDraft({
                              assignee: next
                                 ? {
                                      type: next.role === 'Application' ? 'agent' : 'user',
                                      id: next.id,
                                      name: next.name,
                                   }
                                 : null,
                           })
                        }
                     />
                  ) : null}
                  {createFields.project ? (
                     <ProjectSelector
                        project={selectedProject}
                        onChange={(next) => setDraft({ projectId: next?.id ?? null })}
                     />
                  ) : null}
                  <RepositoryPicker
                     value={shownRepository?.fullName}
                     valueProvider={shownRepository?.provider}
                     onSelect={setRepository}
                     placeholder={t('repository')}
                     variant="secondary"
                     size="xs"
                     className="w-auto max-w-44"
                  />

                  <CycleSelector
                     cycleId={draft.cycleId}
                     onChange={(cycleId) => setDraft({ cycleId })}
                  />
                  <ProjectDateSelector
                     label={t('startDate')}
                     date={startDate}
                     disabled={dueDate ? { after: dueDate } : undefined}
                     onChange={(next) => setDraft({ startDate: toDraftDate(next) })}
                  />
                  <ProjectDateSelector
                     label={t('dueDate')}
                     date={dueDate}
                     disabled={startDate ? { before: startDate } : undefined}
                     onChange={(targetDate) => setDraft({ targetDate: toDraftDate(targetDate) })}
                  />
                  <Popover modal>
                     <PopoverTrigger asChild>
                        <Button variant="secondary" size="xs">
                           <TagIcon className="size-3.5" />
                           {draft.labelIds.length > 0
                              ? `${t('labels')} · ${draft.labelIds.length}`
                              : t('labels')}
                        </Button>
                     </PopoverTrigger>
                     <PopoverContent align="start" className="max-h-56 w-56 overflow-y-auto p-1">
                        {labels.map((label) => (
                           <button
                              key={label.id}
                              type="button"
                              onClick={() => toggleLabel(label.id)}
                              className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left hover:bg-accent"
                           >
                              <span
                                 className="size-2 shrink-0 rounded-full"
                                 style={{ backgroundColor: label.color }}
                              />
                              <span className="min-w-0 truncate">{label.name}</span>
                              {draft.labelIds.includes(label.id) ? (
                                 <CheckIcon className="ml-auto size-3.5" />
                              ) : null}
                           </button>
                        ))}
                     </PopoverContent>
                  </Popover>

                  {shownFields.map((definition) => {
                     const raw = draft.properties[definition.id];
                     const filled = raw !== undefined && raw !== null && raw !== '';
                     return (
                        <Popover key={definition.id}>
                           <PopoverTrigger asChild>
                              <Button variant="secondary" size="xs">
                                 <span className="truncate">
                                    {filled
                                       ? `${definition.name} · ${String(raw)}`
                                       : definition.name}
                                 </span>
                              </Button>
                           </PopoverTrigger>
                           <PopoverContent align="start" className="w-56 p-2">
                              <Input
                                 autoFocus
                                 aria-label={definition.name}
                                 className="h-7"
                                 type={
                                    definition.kind === 'number'
                                       ? 'number'
                                       : definition.kind === 'date'
                                         ? 'date'
                                         : 'text'
                                 }
                                 placeholder={definition.name}
                                 value={String(raw ?? '')}
                                 onChange={(event) =>
                                    setDraft({
                                       properties: {
                                          ...draft.properties,
                                          [definition.id]:
                                             definition.kind === 'number'
                                                ? event.target.value === ''
                                                   ? ''
                                                   : Number(event.target.value)
                                                : event.target.value,
                                       },
                                    })
                                 }
                              />
                           </PopoverContent>
                        </Popover>
                     );
                  })}

                  {definitions.length > 0 ? (
                     <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                           <Button
                              variant="secondary"
                              size="xs"
                              aria-label={tp('addProperty')}
                              title={tp('addProperty')}
                           >
                              <Plus className="size-3.5" />
                              {t('properties')}
                           </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
                           {addableFields.length === 0 ? (
                              <DropdownMenuItem disabled>{tp('noProperties')}</DropdownMenuItem>
                           ) : (
                              addableFields.map((definition) => (
                                 <DropdownMenuItem
                                    key={definition.id}
                                    onClick={() =>
                                       setRevealedFields((current) => [...current, definition.id])
                                    }
                                 >
                                    {definition.name}
                                 </DropdownMenuItem>
                              ))
                           )}
                        </DropdownMenuContent>
                     </DropdownMenu>
                  ) : null}
               </div>

               <div className="mt-2.5 min-h-40 pt-2" data-create-description>
                  <TiptapAiEditor
                     value={draft.description}
                     onChange={(description) => setDraft({ description })}
                     placeholder={t('descriptionPlaceholder')}
                     aria-label={t('descriptionPlaceholder')}
                     aiAssist={false}
                     formatting
                     editable={!improving}
                     className="min-h-56 [&_.ProseMirror]:!min-h-56 [&_.ProseMirror]:bg-transparent"
                  />
               </div>
            </div>

            <div className="flex w-full items-center justify-between gap-3 border-t px-4 py-2.5">
               <div className="flex min-w-0 items-center gap-3">
                  {aiAvailable === true ? (
                     <span
                        className="ai-animated-border h-7"
                        aria-disabled={improveDisabled || undefined}
                     >
                        <Button
                           type="button"
                           variant="outline"
                           size="xxs"
                           className="!h-full min-h-0 border-0 bg-background shadow-none hover:bg-background hover:text-foreground disabled:opacity-100 disabled:bg-background disabled:text-muted-foreground"
                           disabled={improveDisabled}
                           aria-busy={improving || undefined}
                           onClick={() => void improveDescription()}
                        >
                           {improving ? (
                              <Loader2 className="size-3.5 animate-spin" aria-hidden />
                           ) : (
                              <Sparkles className="size-3.5" aria-hidden />
                           )}
                           {improving ? t('improving') : t('improve')}
                        </Button>
                     </span>
                  ) : null}
                  {draft.assignee?.type === 'agent' ? (
                     <CreatePluginSelect
                        workspaceId={workspaceId}
                        value={draft.pluginIds}
                        onChange={(pluginIds) => setDraft({ pluginIds })}
                     />
                  ) : null}
               </div>
               <Button
                  className="shrink-0"
                  disabled={pending || improving}
                  onClick={() => void create()}
               >
                  <CheckIcon className="size-4" aria-hidden />
                  {pending ? t('creating') : t('create')}
               </Button>
            </div>
         </DialogContent>
         {runConfirm.dialog}
      </Dialog>
   );
}
