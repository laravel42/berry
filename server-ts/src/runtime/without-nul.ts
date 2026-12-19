/**
 * A copy of `value` with every NUL character (U+0000) removed from its
 * strings and keys.
 *
 * PostgreSQL cannot store NUL in text or jsonb ("unsupported Unicode escape
 * sequence"), and a runtime's events carry whatever a command printed or a
 * file held: on 2026-12-19 one NUL in a command's output failed the write of
 * the run's event log, the run could not record its end, and it was swept as
 * abandoned. Values without NUL are returned as they are.
 */
export function withoutNul<T>(value: T): T {
   return clean(value) as T;
}

function clean(value: unknown): unknown {
   if (typeof value === 'string') return value.includes('\u0000') ? value.replaceAll('\u0000', '') : value;
   if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
         const next = clean(item);
         if (next !== item) changed = true;
         return next;
      });
      return changed ? out : value;
   }
   if (value !== null && typeof value === 'object') {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
         const cleanKey = key.includes('\u0000') ? key.replaceAll('\u0000', '') : key;
         const next = clean(item);
         if (next !== item || cleanKey !== key) changed = true;
         out[cleanKey] = next;
      }
      return changed ? out : value;
   }
   return value;
}
