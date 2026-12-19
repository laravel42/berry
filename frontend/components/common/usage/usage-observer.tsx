'use client';

import { useTranslations } from 'next-intl';

import { ChartPanel } from '@/components/common/charts/charts';
import { formatAge, formatSpan, type LearningAction, type LearningModel } from '@/lib/usage';

const MODELS_SHOWN = 8;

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
   const worst = [...models].sort((a, b) => b.worstSilenceSeconds - a.worstSilenceSeconds).slice(0, MODELS_SHOWN);

   return (
      <div className="grid gap-5 lg:grid-cols-12">
         <ChartPanel
            title={t('actionsTitle')}
            hint={t('actionsHint')}
            className="lg:col-span-7"
         >
            {actions.length === 0 ? (
               <p className="text-muted-foreground">{t('actionsEmpty')}</p>
            ) : (
               <ul className="flex flex-col divide-y">
                  {actions.map((action) => {
                     const silentMs = Number(
                        (action.detail as { silentForMs?: number } | null)?.silentForMs ?? NaN
                     );
                     const rawReason =
                        action.detail && 'reason' in action.detail
                           ? String((action.detail as { reason?: unknown }).reason ?? '')
                           : '';
                     const reason =
                        rawReason === 'task_moved_on'
                           ? t('reasonTaskMovedOn')
                           : rawReason === 'busy'
                             ? t('reasonBusy')
                             : rawReason
                               ? t('reasonOther')
                               : null;
                     return (
                        <li key={action.id} className="flex flex-wrap items-baseline gap-x-2 py-2">
                           <span className="font-medium">
                              {action.kind === 'stall_auto_restart'
                                 ? t('stallAutoRestart')
                                 : action.kind === 'stall_not_restarted'
                                   ? t('stallNotRestarted')
                                     : t('otherAction')}
                           </span>
                           {Number.isFinite(silentMs) ? (
                              <span className="text-muted-foreground">
                                 {t('silentFor', { span: formatSpan(Math.round(silentMs / 1000)) })}
                              </span>
                           ) : null}
                           {reason ? <span className="text-muted-foreground">{reason}</span> : null}
                           <span className="ml-auto text-muted-foreground">
                              {t('at', { age: formatAge(action.at) })}
                           </span>
                        </li>
                     );
                  })}
               </ul>
            )}
         </ChartPanel>
         <ChartPanel
            title={t('modelsTitle')}
            hint={t('modelsHint')}
            className="lg:col-span-5"
         >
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
