'use client';

import { useAiProvidersStore } from '@/store/ai-providers-store';
import { useSessionStore } from '@/store/session-store';
import { useEffect } from 'react';

/**
 * Whether AI features are offered in the current workspace: true only once
 * the server says an AI provider is connected that can run. Null while that
 * is being asked, so a surface can hold rather than flash a control that is
 * about to disappear. Callers show AI only on `true`.
 */
export function useAiAvailable(): boolean | null {
   const workspaceId = useSessionStore((state) => state.workspace?.id ?? null);
   const known = useAiProvidersStore((state) => state.workspaceId);
   const connected = useAiProvidersStore((state) => state.connected);
   const load = useAiProvidersStore((state) => state.load);

   useEffect(() => {
      if (workspaceId && known !== workspaceId) void load(workspaceId);
   }, [workspaceId, known, load]);

   if (!workspaceId) return false;
   return known === workspaceId ? connected : null;
}
