'use client';

import { useTranslations } from 'next-intl';

import { ChartPanel } from '@/components/common/charts/charts';
import { formatAge, formatSpan, type LearningAction, type LearningModel } from '@/lib/usage';

const MODELS_SHOWN = 8;

/** Action kinds the run observer writes, to their catalogue strings. */
const KIND_LABEL = {
   stall_auto_restart: 'stallAutoRestart',
   stall_not_restarted: 'stallNotRestarted',
} as const;

/** RestartOutcome reasons, to their catalogue strings. */
const REASON_LABEL = {
   task_moved_on: 'reasonTaskMovedOn',
   busy: 'reasonBusy',
} as const;

type LabelKey =
   'stallAutoRestart' | 'stallNotRestarted' | 'stallCancelledNotRestarted' | 'otherAction';
type ReasonKey = 'reasonTaskMovedOn' | 'reasonBusy' | 'reasonOther';

type ActionRow = {
   id: string;
   labelKey: LabelKey;
   silentForSeconds: number | null;
   reasonKey: ReasonKey | null;
   at: string;
};

function detailNumber(detail: LearningAction['detail'], key: string): number | null {
   const value = detail?.[key];
   return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function reasonKeyOf(detail: LearningAction['detail']): ReasonKey | null {
   const reason = detail?.reason;
   if (typeof reason !== 'string' || reason === '') return null;
   return REASON_LABEL[reason as keyof typeof REASON_LABEL] ?? 'reasonOther';
}

/**
 * The observer writes 'stall_auto_restart' before it tries the restart and
 * 'stall_not_restarted' after it, for the same run. Merge each pair into one
 * "cancelled, not restarted" line, so a run that was never restarted is not
 * also shown as auto-restarted.
 */
function toRows(actions: LearningAction[]): ActionRow[] {
   const autoByRun = new Map<string, LearningAction>();
   const notRestartedByRun = new Map<string, LearningAction>();
   for (const action of actions) {
      if (!action.runId) continue;
      if (action.kind === 'stall_auto_restart') autoByRun.set(action.runId, action);
      if (action.kind === 'stall_not_restarted') notRestartedByRun.set(action.runId, action);
   }
   const silent = (action: LearningAction): number | null => {
      const ms = detailNumber(action.detail, 'silentForMs');
      return ms === null ? null : Math.round(ms / 1000);
   };
   const rows: ActionRow[] = [];
   const consumed = new Set<string>();
   for (const action of actions) {
      if (consumed.has(action.id)) continue;
      const pair =
         action.kind === 'stall_auto_restart'
            ? action.runId
               ? notRestartedByRun.get(action.runId)
               : undefined
            : action.kind === 'stall_not_restarted'
              ? action.runId
                 ? autoByRun.get(action.runId)
                 : undefined
              : undefined;
      if (pair) {
         consumed.add(pair.id);
         const autoRow = action.kind === 'stall_auto_restart' ? action : pair;
         const notRestartedRow = action.kind === 'stall_not_restarted' ? action : pair;
         rows.push({
            id: action.id,
            labelKey: 'stallCancelledNotRestarted',
            silentForSeconds: silent(autoRow),
            reasonKey: reasonKeyOf(notRestartedRow.detail),
            at: action.at,
         });
         continue;
      }
      rows.push({
         id: action.id,
         labelKey: KIND_LABEL[action.kind as keyof typeof KIND_LABEL] ?? 'otherAction',
         silentForSeconds: silent(action),
         reasonKey: reasonKeyOf(action.detail),
         at: action.at,
      });
   }
   return rows;
}

/**
 * The auto-improve loop, made visible: what the run observer decided
 * (learning_actions, e.g. stall auto-restarts) and each model's worst silence
 * (run_model_stats). Both lists are the server's latest rows, not the
 * window's, so this panel says what the loop did lately rather than what the
 * filtered charts cover.
 */
export default function UsageObserver({
   models,
   actions,
}: {
   models: LearningModel[];
   actions: LearningAction[];
}) {
   const t = useTranslations('areas.usage.observer');
   const rows = toRows(actions);
   const worst = [...models]
      .sort((a, b) => b.worstSilenceSeconds - a.worstSilenceSeconds)
      .slice(0, MODELS_SHOWN);

   return (
      <div className="grid gap-5 lg:grid-cols-12">
         <ChartPanel title={t('actionsTitle')} hint={t('actionsHint')} className="lg:col-span-7">
            {rows.length === 0 ? (
               <p className="text-muted-foreground">{t('actionsEmpty')}</p>
            ) : (
               <ul className="flex flex-col divide-y">
                  {rows.map((row) => (
                     <li key={row.id} className="flex flex-wrap items-baseline gap-x-2 py-2">
                        <span className="font-medium">{t(row.labelKey)}</span>
                        {row.silentForSeconds !== null ? (
                           <span className="text-muted-foreground">
                              {t('silentFor', { span: formatSpan(row.silentForSeconds) })}
                           </span>
                        ) : null}
                        {row.reasonKey ? (
                           <span className="text-muted-foreground">{t(row.reasonKey)}</span>
                        ) : null}
                        <span className="ml-auto text-muted-foreground">
                           {t('at', { age: formatAge(row.at) })}
                        </span>
                     </li>
                  ))}
               </ul>
            )}
         </ChartPanel>
         <ChartPanel title={t('modelsTitle')} hint={t('modelsHint')} className="lg:col-span-5">
            {worst.length === 0 ? (
               <p className="text-muted-foreground">{t('modelsEmpty')}</p>
            ) : (
               <div className="overflow-x-auto">
                  <table className="w-full">
                     <thead className="text-left text-muted-foreground">
                        <tr>
                           <th className="py-1 pr-4 font-normal">{t('model')}</th>
                           <th className="py-1 pr-4 font-normal">{t('runtime')}</th>
                           <th className="py-1 pr-4 text-right font-normal">{t('runs')}</th>
                           <th className="py-1 text-right font-normal">{t('worstSilence')}</th>
                        </tr>
                     </thead>
                     <tbody>
                        {worst.map((row) => (
                           <tr key={`${row.runtime}/${row.model}`} className="border-t">
                              <td className="max-w-[14rem] truncate py-1.5 pr-4" title={row.model}>
                                 {row.model}
                              </td>
                              <td className="max-w-[8rem] truncate py-1.5 pr-4" title={row.runtime}>
                                 {row.runtime}
                              </td>
                              <td className="py-1.5 pr-4 text-right tabular-nums">{row.runs}</td>
                              <td className="py-1.5 text-right tabular-nums">
                                 {formatSpan(row.worstSilenceSeconds)}
                              </td>
                           </tr>
                        ))}
                     </tbody>
                  </table>
               </div>
            )}
         </ChartPanel>
      </div>
   );
}
