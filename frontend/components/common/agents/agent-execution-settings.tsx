'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { McpServerManager } from '@/components/common/settings/mcp-servers';
import { FormRow } from '@/components/common/settings/form-row';
import { SettingsSection } from '@/components/common/settings/shared';
import { UnsavedChangesBar } from '@/components/common/unsaved-changes-bar';
import { Button } from '@/components/ui/button';
import { BerryApiError } from '@/lib/api';
import {
   getAgentAccess,
   setAgentAccess,
   updateAgentConfig,
   type Agent,
   type AgentAccess,
   type AgentRoster,
} from '@/lib/agents';
import { bindAgentRuntime, listRuntimes, unbindAgentRuntime, type Runtime } from '@/lib/runtimes';
import { useSessionStore } from '@/store/session-store';
import { useAiAvailable } from '@/hooks/use-ai-available';

/** Same footprint as the tier cards: selected keeps secondary gray, adds a berry border. */
const CHOICE_SIZE = '!h-auto min-h-11 px-4 py-3';
const CHOICE_SELECTED = '!border !border-primary';
const CHOICE_IDLE = '!border !border-transparent';

/** Draft controls a parent can fold into one shared unsaved bar. */
export interface ExecutionUnsaved {
   dirty: boolean;
   busy: boolean;
   discard: () => void;
   save: (options?: { silent?: boolean }) => Promise<void>;
}

const NO_RUNTIME = '__none__';
const DEFAULT_CONCURRENCY = 1;

const reason = (error: unknown, fallback: string) =>
   error instanceof BerryApiError ? error.message : fallback;

const concurrencyOf = (agent: Agent) => agent.maxConcurrency ?? DEFAULT_CONCURRENCY;

function accessModeOf(
   access: AgentAccess | null,
   sessionUserId: string | undefined
): 'me' | 'workspace' {
   if (
      access?.assign === 'listed' &&
      access.members.length === 1 &&
      access.members[0] === sessionUserId
   ) {
      return 'me';
   }
   return 'workspace';
}

function accessDraftFor(
   mode: 'me' | 'workspace',
   sessionUserId: string | undefined,
   baseline: AgentAccess | null
): AgentAccess {
   if (mode === 'workspace') {
      return {
         assign: 'everyone',
         mention: 'everyone',
         members: baseline?.members ?? [],
      };
   }
   return {
      assign: 'listed',
      mention: 'listed',
      members: sessionUserId ? [sessionUserId] : [],
   };
}

interface AgentExecutionSettingsProps {
   agent: Agent;
   roster: AgentRoster | undefined;
   readOnly: boolean;
   onChange: (agent: Agent) => void;
   /** Re-read the roster after a runtime binding changes. */
   onRosterStale: () => void;
   /** Told whenever a section holds unsaved settings, for the page's leave guard. */
   onDirtyChange: (dirty: boolean) => void;
   /** Called when the server refuses a write, so the page can say so once. */
   onForbidden: () => void;
   /**
    * Which part a tabbed page shows; the others stay mounted, hidden, so their
    * drafts survive a tab switch. `none` hides every part but the unsaved bar.
    * Absent: all of them, each under its own heading; on a tab the tab names
    * the part, so a heading that would repeat it is left out.
    */
   view?: ExecutionView;
   /**
    * When false, this pane does not draw its own bar — the parent folds the
    * draft into one shared strip via `onUnsavedChange`.
    */
   showUnsavedBar?: boolean;
   /** Publishes discard/save so a parent can own a single unsaved bar. */
   onUnsavedChange?: (unsaved: ExecutionUnsaved | null) => void;
}

export type ExecutionView = 'mcp' | 'runtime' | 'none';

/**
 * Where and how the agent runs: its MCP servers, runtime, concurrency, and who
 * may assign it work.
 *
 * Every section is a draft until Save on the one unsaved bar, MCP enable
 * switches included; adding, editing or removing a server writes at once, as
 * it does on the workspace MCP page.
 */
export default function AgentExecutionSettings({
   agent,
   roster,
   readOnly,
   onChange,
   onRosterStale,
   onDirtyChange,
   onForbidden,
   view,
   showUnsavedBar = true,
   onUnsavedChange,
}: AgentExecutionSettingsProps) {
   const hidden = (part: Exclude<ExecutionView, 'none'>) => view !== undefined && view !== part;
   const t = useTranslations('agentsChat.detail');
   const common = useTranslations('agentsChat.common');
   const list = useTranslations('agentsChat.list');
   const sessionUserId = useSessionStore((state) => state.user?.id);
   // Runtime and concurrency only matter when a run can happen: hidden with no AI provider.
   const aiAvailable = useAiAvailable() === true;

   const failed = useCallback(
      (error: unknown) => {
         if (error instanceof BerryApiError && error.status === 403) onForbidden();
         toast.error(reason(error, t('failureUnknown')));
      },
      [onForbidden, t]
   );

   const [runtimeId, setRuntimeId] = useState(roster?.runtimeId ?? null);
   const [concurrency, setConcurrency] = useState(() => concurrencyOf(agent));
   const [accessBaseline, setAccessBaseline] = useState<AgentAccess | null>(null);
   const [accessMode, setAccessMode] = useState<'me' | 'workspace'>('workspace');
   const [saving, setSaving] = useState(false);
   const [runtimes, setRuntimes] = useState<Runtime[]>([]);
   const [mcpDirty, setMcpDirty] = useState(false);
   const [mcpEpoch, setMcpEpoch] = useState(0);
   const flushMcpEnabled = useRef<(() => Promise<void>) | null>(null);

   useEffect(() => {
      setConcurrency(agent.maxConcurrency ?? DEFAULT_CONCURRENCY);
   }, [agent.maxConcurrency]);

   useEffect(() => {
      setRuntimeId(roster?.runtimeId ?? null);
   }, [roster?.runtimeId]);

   useEffect(() => {
      listRuntimes().then(setRuntimes, () => setRuntimes([]));
      getAgentAccess(agent.id).then(
         (access) => {
            setAccessBaseline(access);
            setAccessMode(accessModeOf(access, sessionUserId));
         },
         () => {
            setAccessBaseline(null);
            setAccessMode('workspace');
         }
      );
   }, [agent.id, sessionUserId]);

   const baselineAccessMode = accessModeOf(accessBaseline, sessionUserId);

   const runtimeDirty = (runtimeId ?? null) !== (roster?.runtimeId ?? null);
   const concurrencyDirty = concurrency !== concurrencyOf(agent);
   const accessDirty = accessMode !== baselineAccessMode;

   const dirty = mcpDirty || runtimeDirty || concurrencyDirty || accessDirty;

   useEffect(() => {
      onDirtyChange(dirty);
   }, [dirty, onDirtyChange]);

   const discard = useCallback(() => {
      setMcpDirty(false);
      setMcpEpoch((value) => value + 1);
      setRuntimeId(roster?.runtimeId ?? null);
      setConcurrency(concurrencyOf(agent));
      setAccessMode(baselineAccessMode);
   }, [agent, baselineAccessMode, roster?.runtimeId]);

   const save = useCallback(
      async (options?: { silent?: boolean }) => {
         setSaving(true);
         try {
            let next = agent;
            const config: Parameters<typeof updateAgentConfig>[1] = {};
            if (concurrencyDirty) config.maxConcurrency = concurrency;

            if (Object.keys(config).length > 0) {
               next = await updateAgentConfig(agent.id, config);
            }

            if (mcpDirty) await flushMcpEnabled.current?.();

            if (runtimeDirty) {
               const previous = roster?.runtimeId ?? null;
               if (runtimeId === null) {
                  if (previous) await unbindAgentRuntime(previous, agent.id);
               } else {
                  await bindAgentRuntime(runtimeId, agent.id);
               }
               onRosterStale();
            }

            if (accessDirty) {
               const draft = accessDraftFor(accessMode, sessionUserId, accessBaseline);
               next = await setAgentAccess(agent.id, draft);
               setAccessBaseline(draft);
            }

            onChange(next);
            if (!options?.silent) toast.success(common('saved'));
         } catch (error) {
            failed(error);
            if (accessDirty) {
               getAgentAccess(agent.id).then(
                  (access) => {
                     setAccessBaseline(access);
                     setAccessMode(accessModeOf(access, sessionUserId));
                  },
                  () => undefined
               );
            }
            throw error;
         } finally {
            setSaving(false);
         }
      },
      [
         accessBaseline,
         accessDirty,
         accessMode,
         agent,
         common,
         concurrency,
         concurrencyDirty,
         failed,
         mcpDirty,
         onChange,
         onRosterStale,
         roster?.runtimeId,
         runtimeDirty,
         runtimeId,
         sessionUserId,
      ]
   );

   useEffect(() => {
      if (!onUnsavedChange) return;
      onUnsavedChange({ dirty, busy: saving, discard, save });
      return () => onUnsavedChange(null);
   }, [dirty, saving, discard, save, onUnsavedChange]);

   // The form scrolls; the save bar stays on the bottom edge of the tab, full width.
   return (
      <div className="flex h-full min-h-0 flex-1 flex-col">
         <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-auto px-8 py-6">
            <div hidden={hidden('mcp')}>
               <SettingsSection
                  title={view === undefined ? t('capMcpAgent') : undefined}
                  description={t('capMcpAgentHint')}
               >
                  <McpServerManager
                     key={mcpEpoch}
                     agentId={agent.id}
                     readOnly={readOnly}
                     deferEnabled
                     onEnabledDirtyChange={setMcpDirty}
                     onRegisterFlushEnabled={(flush) => {
                        flushMcpEnabled.current = flush;
                     }}
                  />
               </SettingsSection>
            </div>

            {/* Runtime, concurrency and access: form rows, label and caption beside the control. */}
            <div hidden={hidden('runtime')} className="flex flex-col">
               {aiAvailable ? (
                  <>
                     <FormRow label={t('setRuntime')} caption={t('setRuntimeHint')}>
                        <div
                           className="flex flex-wrap gap-2"
                           role="group"
                           aria-label={t('setRuntime')}
                        >
                           {[
                              { id: null, label: t('setRuntimeNone') },
                              ...runtimes.map((runtime) => ({
                                 id: runtime.id,
                                 label:
                                    runtime.status === 'active'
                                       ? runtime.name
                                       : `${runtime.name} · ${list('runtimeUnreachable')}`,
                              })),
                           ].map((choice) => {
                              const selected = (runtimeId ?? null) === choice.id;
                              return (
                                 <Button
                                    key={choice.id ?? NO_RUNTIME}
                                    size="xs"
                                    variant="secondary"
                                    className={`${CHOICE_SIZE} ${selected ? CHOICE_SELECTED : CHOICE_IDLE}`}
                                    disabled={readOnly}
                                    aria-pressed={selected}
                                    onClick={() => setRuntimeId(choice.id)}
                                 >
                                    {choice.label}
                                 </Button>
                              );
                           })}
                        </div>
                     </FormRow>

                     <FormRow label={t('setConcurrency')} caption={t('setConcurrencyHint')}>
                        <div className="grid grid-cols-5 gap-2">
                           {([1, 2, 3, 4, 5] as const).map((level) => {
                              const selected = concurrency === level;
                              return (
                                 <Button
                                    key={level}
                                    size="xs"
                                    variant="secondary"
                                    className={`${CHOICE_SIZE} ${selected ? CHOICE_SELECTED : CHOICE_IDLE}`}
                                    disabled={readOnly || saving}
                                    aria-pressed={selected}
                                    onClick={() => setConcurrency(level)}
                                 >
                                    {level}
                                 </Button>
                              );
                           })}
                        </div>
                     </FormRow>
                  </>
               ) : null}

               <FormRow label={t('setAccess')} caption={t('setAccessHint')}>
                  <div className="flex flex-wrap gap-2">
                     {(
                        [
                           ['me', t('accessOnlyMe')],
                           ['workspace', t('accessWorkspace')],
                        ] as const
                     ).map(([mode, label]) => {
                        const selected = accessMode === mode;
                        return (
                           <Button
                              key={mode}
                              size="xs"
                              variant="secondary"
                              className={`${CHOICE_SIZE} ${selected ? CHOICE_SELECTED : CHOICE_IDLE}`}
                              disabled={readOnly || !accessBaseline}
                              aria-pressed={selected}
                              onClick={() => setAccessMode(mode)}
                           >
                              {label}
                           </Button>
                        );
                     })}
                  </div>
               </FormRow>
            </div>
         </div>

         {showUnsavedBar && !readOnly && dirty ? (
            <UnsavedChangesBar busy={saving} onDiscard={discard} onSave={() => void save()} />
         ) : null}
      </div>
   );
}
