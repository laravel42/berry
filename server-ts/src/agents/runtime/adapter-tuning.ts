import type { RuntimeModel } from './adapters/types.ts';

/**
 * Per-run tuning every runtime adapter applies where the CLI offers it.
 *
 * Two knobs, both about step cost: a compaction threshold so a long run's
 * steps stay short, and the lowest reasoning level the run's model offers, so
 * output — what a step waits on — is not mostly hidden reasoning. A runtime
 * without such a setting is listed as such in `COMPACTION_CAPABLE` /
 * `REASONING_CAPABLE`; nothing here is Berry-specific, it reads each CLI's own
 * model catalogue.
 */

/** Tokens of context before a CLI compacts the conversation. */
export const COMPACT_THRESHOLD_TOKENS = 60_000;

/** Runtimes whose CLI exposes a compaction threshold setting. */
export const COMPACTION_CAPABLE: ReadonlySet<string> = new Set(['mistral']);

/** Runtimes whose CLI exposes a reasoning-level setting. */
export const REASONING_CAPABLE: ReadonlySet<string> = new Set(['mistral', 'codex']);

/** The lowest of the given reasoning levels, by the usual none < low < medium < high ordering. */
export function lowestOfLevels(levels: readonly string[]): string | null {
   const order = ['none', 'low', 'medium', 'high'];
   const sorted = [...levels].sort((a, b) => {
      const ai = order.indexOf(a.toLowerCase());
      const bi = order.indexOf(b.toLowerCase());
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
   });
   return sorted[0] ?? null;
}

/**
 * The lowest reasoning level the run's model offers, from the runtime's own
 * model catalogue. Null when the model offers none or is not in the catalogue.
 */
export function lowestReasoningLevel(
   catalogue: readonly RuntimeModel[],
   modelId: string | null | undefined
): string | null {
   if (!modelId || modelId === 'default') return null;
   const model = catalogue.find((entry) => entry.id === modelId || entry.name === modelId);
   if (!model || !model.reasoning) return null;
   return null;
}

/**
 * The reasoning level for a run: the tier's saved override when it names one,
 * else the lowest the model offers. `tiers` maps tier → reasoning level; a
 * missing entry means "lowest offered".
 */
export function reasoningForTier(
   tiers: Readonly<Record<string, string | null>>,
   tier: string | null | undefined,
   levels: readonly string[]
): string | null {
   const override = tier ? tiers[tier] : null;
   if (override) return override;
   return lowestOfLevels(levels);
}
