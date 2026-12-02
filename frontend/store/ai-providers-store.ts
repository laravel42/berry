import { fetchAiProvidersConnected } from '@/lib/auth';
import { create } from 'zustand';

/**
 * Whether the current workspace has an AI provider connected that can run.
 *
 * Berry has no model of its own: with nothing connected, chat and the AI
 * helpers would only ever fail, so they are not offered. One answer is kept
 * per workspace and shared by every surface; connecting or disconnecting a
 * provider asks again (`refreshAiProviders`).
 */
interface AiProvidersState {
   workspaceId: string | null;
   /** Null until the workspace above has been asked about. */
   connected: boolean | null;
   load: (workspaceId: string) => Promise<void>;
}

let asking: { workspaceId: string; promise: Promise<void> } | null = null;

export const useAiProvidersStore = create<AiProvidersState>((set, get) => ({
   workspaceId: null,
   connected: null,
   load: (workspaceId) => {
      if (asking?.workspaceId === workspaceId) return asking.promise;
      if (get().workspaceId !== workspaceId) set({ workspaceId, connected: null });
      const promise = fetchAiProvidersConnected(workspaceId)
         .then((connected) => {
            if (get().workspaceId === workspaceId) set({ connected });
         })
         .finally(() => {
            if (asking?.promise === promise) asking = null;
         });
      asking = { workspaceId, promise };
      return promise;
   },
}));

/** Asks again for the workspace in view, after a provider connects or disconnects. */
export function refreshAiProviders(): void {
   const { workspaceId, load } = useAiProvidersStore.getState();
   if (workspaceId) void load(workspaceId);
}
