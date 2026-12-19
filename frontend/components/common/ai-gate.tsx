'use client';

import {
   EmptyState,
   EmptyStateActions,
   EmptyStateMark,
   EmptyStateText,
   EmptyStateTitle,
} from '@/components/common/empty-state';
import { Button } from '@/components/ui/button';
import { useAiAvailable } from '@/hooks/use-ai-available';
import { WORKSPACE_SLUG } from '@/lib/config';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';

/**
 * A page that only works with a model: chat, the agent builder. Berry has no
 * model of its own, so with no AI provider connected the page says so and
 * points at Settings → AI providers instead. Nothing renders while the answer
 * is in flight, so the page never flashes before it is replaced.
 */
export function AiGate({ children }: { children: ReactNode }) {
   const t = useTranslations('common.aiGate');
   const available = useAiAvailable();
   const params = useParams<{ orgId?: string }>();
   const orgId = params?.orgId || WORKSPACE_SLUG;

   if (available === null) return null;
   if (available) return <>{children}</>;
   return (
      <EmptyState icon={<EmptyStateMark label={t('title')} />}>
         <EmptyStateTitle>{t('title')}</EmptyStateTitle>
         <EmptyStateText>{t('body')}</EmptyStateText>
         <EmptyStateActions>
            <Button asChild size="sm">
               <Link href={`/${orgId}/settings/runtimes`}>{t('action')}</Link>
            </Button>
         </EmptyStateActions>
      </EmptyState>
   );
}
