'use client';

import { BerryMark } from '@/components/brand/berry-mark';
import { TiptapAiEditor } from '@/components/common/editor/tiptap-ai-editor';
import { ActorAvatar } from '@/components/common/issues/actor-avatar';
import { PickerChipButton } from '@/components/common/pickers/option-picker';
import { PriorityPicker } from '@/components/common/pickers/priority-picker';
import { StatusPicker } from '@/components/common/pickers/status-picker';
import { AgentDraftPanel } from '@/components/common/projects/create-project/agent-draft-panel';
import { useAiAvailable } from '@/hooks/use-ai-available';
import { ProjectDateSelector } from '@/components/common/projects/create-project/date-selector';
import {
   defaultProjectCreateStatus,
   projectCreateStatusOptions,
} from '@/components/common/projects/create-project/project-status-options';
import { LeadPicker, leadCandidates } from '@/components/common/projects/lead-picker';
import {
   memberCandidates,
   MembersChipContent,
   MembersPicker,
} from '@/components/common/projects/members-picker';
import { RepositoryPickers } from '@/components/common/projects/repository-selector';
import { Button } from '@/components/ui/button';
import {
   Dialog,
   DialogContent,
   DialogDescription,
   DialogFooter,
   DialogHeader,
   DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { priorities } from '@/data/priorities';
import type { Status } from '@/data/status';
import type { User } from '@/data/users';
import { BerryApiError } from '@/lib/api';
import { WORKSPACE_NAME } from '@/lib/config';
import {
   isProjectDraftPriority,
   isProjectDraftStatus,
   type ProjectDraftFields,
   type ProjectDraftPatch,
} from '@/lib/editor-ai';
import { createWorkspaceProject, generateProjectMilestones } from '@/lib/projects';
import type { Milestone } from '@/lib/milestones';
import { cn } from '@/lib/utils';
import { useCreateProjectStore } from '@/store/create-project-store';
import { useMembersStore } from '@/store/members-store';
import { useMilestonesStore } from '@/store/milestones-store';
import { useProjectsStore } from '@/store/projects-store';
import { useSessionStore } from '@/store/session-store';
import { format, isValid, parseISO } from 'date-fns';
import { Check, ChevronRight, Sparkles, User as UserIcon, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

interface ProjectFormState {
   name: string;
   description: string;
   status: Status;
   priority: (typeof priorities)[number];
   /** Absent until someone is chosen. */
   lead?: User;
   /** People on the project; empty until someone is chosen. */
   members: User[];
   startDate?: Date;
   targetDate?: Date;
   /** owner/name or GitLab path, or undefined for a project that delivers nowhere yet. */
   githubRepo?: string;
   gitlabRepo?: string;
}

function toIsoDate(date?: Date): string | undefined {
   return date ? format(date, 'yyyy-MM-dd') : undefined;
}

function fromIsoDate(value: string): Date | undefined {
   const date = parseISO(value);
   return isValid(date) ? date : undefined;
}

/** The form in the assistant's terms: ids, not the picker objects. */
function toDraftFields(form: ProjectFormState): ProjectDraftFields {
   return {
      name: form.name,
      description: form.description,
      status: isProjectDraftStatus(form.status.id) ? form.status.id : 'to-do',
      priority: isProjectDraftPriority(form.priority.id) ? form.priority.id : 'no-priority',
      startDate: toIsoDate(form.startDate) ?? null,
      targetDate: toIsoDate(form.targetDate) ?? null,
      repository: form.githubRepo ?? form.gitlabRepo ?? null,
   };
}

/**
 * The assistant's patch, applied to the form. Only fields the form has
 * pickers for move; the lead and repository stay the person's to choose.
 */
function applyDraftPatch(form: ProjectFormState, patch: ProjectDraftPatch): ProjectFormState {
   const next = { ...form };
   if (patch.name) next.name = patch.name;
   if (patch.description !== undefined) next.description = patch.description;
   if (patch.status) {
      const option = projectCreateStatusOptions.find((entry) => entry.status.id === patch.status);
      if (option) next.status = option.status;
   }
   if (patch.priority) {
      const priority = priorities.find((entry) => entry.id === patch.priority);
      if (priority) next.priority = priority;
   }
   if (patch.startDate) next.startDate = fromIsoDate(patch.startDate) ?? next.startDate;
   if (patch.targetDate) next.targetDate = fromIsoDate(patch.targetDate) ?? next.targetDate;
   return next;
}

/** Shared create-project dialog — opened from the header or board column "+". */
export function CreateProjectDialog() {
   const workspace = useSessionStore((state) => state.workspace);
   const addProject = useProjectsStore((state) => state.addProject);
   const upsertMilestone = useMilestonesStore((state) => state.upsertMilestone);
   const { isOpen, defaultStatus, closeModal } = useCreateProjectStore();
   const [pending, setPending] = useState(false);
   // Folded away by default: the form is the product, the assistant an offer.
   const [assistant, setAssistant] = useState(false);
   // The assistant and the milestones drafted from a brief call a model; with
   // no AI provider connected neither is offered.
   const aiAvailable = useAiAvailable() === true;

   const createDefaultForm = useCallback(
      (): ProjectFormState => ({
         name: '',
         description: '',
         status: defaultStatus ?? defaultProjectCreateStatus.status,
         priority: priorities.find((entry) => entry.id === 'no-priority')!,
         members: [],
      }),
      [defaultStatus]
   );

   const [form, setForm] = useState<ProjectFormState>(createDefaultForm);
   const members = useMembersStore((state) => state.members);

   useEffect(() => {
      if (isOpen) {
         setForm(createDefaultForm());
         setAssistant(false);
      }
   }, [isOpen, createDefaultForm]);

   const createProject = async () => {
      const trimmed = form.name.trim();
      if (!trimmed) {
         toast.error('Project name is required');
         return;
      }
      if (!workspace) {
         toast.error('Workspace is not ready');
         return;
      }
      if (form.startDate && form.targetDate && form.targetDate < form.startDate) {
         toast.error('Target date must be on or after the start date');
         return;
      }
      setPending(true);
      try {
         const project = await createWorkspaceProject({
            workspaceId: workspace.id,
            name: trimmed,
            description: form.description.trim() || undefined,
            statusId: form.status.id,
            priorityId: form.priority.id,
            startDate: toIsoDate(form.startDate),
            targetDate: toIsoDate(form.targetDate),
            githubRepo: form.githubRepo,
            gitlabRepo: form.gitlabRepo,
            lead: form.lead ?? null,
         });
         addProject({
            ...project,
            lead: form.lead ?? null,
            status: form.status,
            priority: form.priority,
         });
         toast.success('Project created');
         closeModal();
         const brief = form.description.trim();
         if (brief && aiAvailable) {
            void generateProjectMilestones(project.id)
               .then((nodes) => {
                  for (const node of nodes) {
                     const milestone: Milestone = {
                        id: node.id,
                        workspaceId: node.workspaceId,
                        projectId: node.projectId,
                        title: node.title,
                        description: node.description,
                        status: 'planned',
                        targetDate: node.targetDate,
                        sortOrder: node.sortOrder,
                        createdAt: node.createdAt,
                        updatedAt: node.updatedAt,
                     };
                     upsertMilestone(milestone);
                  }
                  if (nodes.length > 0) {
                     toast.success(
                        nodes.length === 1
                           ? 'Generated 1 milestone'
                           : `Generated ${nodes.length} milestones`
                     );
                  }
               })
               .catch((error) => {
                  toast.error(
                     error instanceof BerryApiError
                        ? error.message
                        : 'Could not generate milestones'
                  );
               });
         }
      } catch (error) {
         toast.error(error instanceof BerryApiError ? error.message : 'Could not create project');
      } finally {
         setPending(false);
      }
   };

   return (
      <Dialog open={isOpen} onOpenChange={(open) => !open && closeModal()}>
         <DialogContent
            showCloseButton={false}
            className={cn(
               'flex w-full h-[min(42rem,calc(100vh-3.5rem))] flex-row gap-0 p-0 shadow-lg top-[5vh] translate-y-0 transition-[max-width]',
               assistant ? 'sm:max-w-[63rem]' : 'sm:max-w-[52rem]'
            )}
         >
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
               <DialogHeader className="px-6 pt-5 pb-0">
                  <DialogTitle className="sr-only">New project</DialogTitle>
                  <DialogDescription className="sr-only">
                     Name the project, set its properties, and add an optional description.
                  </DialogDescription>
                  <div className="flex items-center justify-between gap-3">
                     <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                        <BerryMark size="sm" />
                        <span className="font-medium text-foreground">{WORKSPACE_NAME}</span>
                        <ChevronRight className="size-3.5 shrink-0" />
                        <span className="truncate">New project</span>
                     </div>
                     {/* With the assistant open its panel carries Hide and Close,
                      so the header does not show a second close. */}
                     {assistant ? null : (
                        <div className="flex shrink-0 items-center gap-1">
                           <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              aria-label="Close"
                              onClick={closeModal}
                           >
                              <X className="size-4" />
                           </Button>
                        </div>
                     )}
                  </div>
               </DialogHeader>

               <form
                  className="flex min-h-0 flex-1 flex-col"
                  onSubmit={(event) => {
                     event.preventDefault();
                     void createProject();
                  }}
               >
                  <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pt-5 pb-4">
                     <label htmlFor="create-project-name" className="sr-only">
                        Project name
                     </label>
                     <Input
                        id="create-project-name"
                        data-heading="h1"
                        data-create-title
                        autoFocus
                        plain
                        className="h-auto border-none bg-transparent px-0 font-medium text-foreground shadow-none placeholder:text-placeholder"
                        placeholder="Project name"
                        value={form.name}
                        onChange={(event) => setForm({ ...form, name: event.target.value })}
                     />

                     <div className="mt-4 flex flex-wrap items-center gap-1.5">
                        <StatusPicker
                           variant="chip"
                           status={form.status}
                           options={projectCreateStatusOptions}
                           onChange={(status) => setForm({ ...form, status })}
                        />
                        <PriorityPicker
                           variant="chip"
                           priority={form.priority}
                           onChange={(priority) => setForm({ ...form, priority })}
                        />
                        {/* Nothing is preselected. Leaving it empty is a project with no lead. */}
                        <LeadPicker
                           lead={form.lead}
                           candidates={leadCandidates(members, undefined)}
                           onChange={(lead) => setForm({ ...form, lead })}
                        >
                           <PickerChipButton>
                              {form.lead ? (
                                 <>
                                    <ActorAvatar user={form.lead} size="sm" className="size-4" />
                                    <span>{form.lead.name}</span>
                                 </>
                              ) : (
                                 <>
                                    <UserIcon className="size-3.5" />
                                    <span>Lead</span>
                                 </>
                              )}
                           </PickerChipButton>
                        </LeadPicker>
                        <MembersPicker
                           value={form.members}
                           candidates={memberCandidates(members)}
                           onChange={(next) => setForm({ ...form, members: next })}
                        >
                           <PickerChipButton aria-label="Members">
                              <MembersChipContent members={form.members} />
                           </PickerChipButton>
                        </MembersPicker>
                        <ProjectDateSelector
                           label="Start"
                           date={form.startDate}
                           onChange={(startDate) => setForm({ ...form, startDate })}
                        />
                        <ProjectDateSelector
                           label="Target"
                           date={form.targetDate}
                           onChange={(targetDate) => setForm({ ...form, targetDate })}
                        />
                        {/* Held in form state rather than saved on selection: the
                         project does not exist yet, so there is nothing to link
                         until it is created. Styled like the sibling chips; the
                         width cap makes a long repository name truncate instead
                         of wrapping the property row. */}
                        <RepositoryPickers
                           value={form.gitlabRepo ?? form.githubRepo}
                           valueProvider={
                              form.gitlabRepo ? 'gitlab' : form.githubRepo ? 'github' : undefined
                           }
                           placeholder="Repository"
                           variant="secondary"
                           size="xs"
                           className="max-w-56"
                           onSelect={(choice) =>
                              setForm({
                                 ...form,
                                 githubRepo:
                                    choice?.provider === 'github' ? choice.fullName : undefined,
                                 gitlabRepo:
                                    choice?.provider === 'gitlab' ? choice.fullName : undefined,
                              })
                           }
                        />
                     </div>

                     <label htmlFor="create-project-description" className="sr-only">
                        Description
                     </label>
                     <div
                        className="mt-5 min-h-40 flex-1 border-t border-border/60 pt-4"
                        data-create-description
                     >
                        <TiptapAiEditor
                           value={form.description}
                           onChange={(description) => setForm({ ...form, description })}
                           placeholder="Write a description or collect the work…"
                           aria-label="Project description"
                           className="min-h-40"
                           aiAssist={false}
                        />
                     </div>
                  </div>

                  <DialogFooter className="flex-row items-center justify-end gap-2 border-t px-6 py-3">
                     {/* Open, the assistant panel is the agent; the button would only repeat it. */}
                     {assistant || !aiAvailable ? null : (
                        <span className="ai-animated-border mr-auto h-7">
                           <Button
                              type="button"
                              variant="outline"
                              size="xxs"
                              className="!h-full min-h-0 border-0 bg-background shadow-none hover:bg-background hover:text-foreground"
                              onClick={() => setAssistant(true)}
                           >
                              <Sparkles className="size-3.5" aria-hidden="true" />
                              Create with agent
                           </Button>
                        </span>
                     )}
                     <Button
                        type="submit"
                        className="shrink-0"
                        disabled={pending || !form.name.trim()}
                     >
                        <Check className="size-4" aria-hidden />
                        {pending ? 'Creating…' : 'Create project'}
                     </Button>
                  </DialogFooter>
               </form>
            </div>

            {assistant && aiAvailable ? (
               <AgentDraftPanel
                  draft={toDraftFields(form)}
                  onPatch={(patch) => setForm((current) => applyDraftPatch(current, patch))}
                  onHide={() => setAssistant(false)}
                  onClose={closeModal}
               />
            ) : null}
         </DialogContent>
      </Dialog>
   );
}
