import type { Sql } from '../db/pool.ts';
import type { TranscriptMessage } from './envelope.ts';

/**
 * The conversation a cold runtime restores: earlier runs of this agent on
 * this issue (or chat), as the text Berry recorded — what was asked, and what
 * the agent said. Tool calls are not in it; the ledger never stored their
 * arguments, and the warm path keeps them when it can.
 *
 * It is paid for on every step of the run it opens, and a CLI runtime pastes
 * it into its prompt as text, so it is kept small: the newest run says what it
 * said in full, an older one by its summary (its final report) when it has
 * one, and what each was asked is cut to its opening, since the task it
 * repeats is in the new message anyway.
 */

/** Matches the runtime's SlidingWindowConversationManager window (`WINDOW_SIZE` in agents/runtime/agent.ts). */
const TRANSCRIPT_MESSAGES = 60;
export const TRANSCRIPT_CHARS = 30_000;

/** What the newest earlier run was asked, at most; an older one's, less. */
const NEWEST_ASKED_CHARS = 4_000;
const OLDER_ASKED_CHARS = 1_500;

/** Less than this of a cut message reads as noise, and the transcript stops before it. */
const MIN_CUT_CHARS = 500;

const CUT = '[…]';

export interface TranscriptRun {
   asked: string;
   /** Everything the agent said during the run. */
   output: string | null;
   /** Its final report, when it finished with one. */
   summary: string | null;
}

export async function buildTranscript(
   sql: Sql,
   input: {
      agentId: string;
      issueId: string | null;
      chatSessionId: string | null;
      excludeRunId: string;
      maxMessages?: number;
      maxChars?: number;
   }
): Promise<TranscriptMessage[]> {
   if (!input.issueId && !input.chatSessionId) return [];
   const rows = await sql`
      SELECT r.prompt, r.instructions, r.output, r.summary, i.title,
             CASE WHEN i.id IS NULL THEN NULL ELSE berry_issue_identifier(r.workspace_id, i.number) END AS identifier
        FROM runs AS r
        LEFT JOIN issues AS i ON i.id = r.issue_id
       WHERE r.agent_id = ${input.agentId}
         AND r.kind = 'agent'
         AND r.id::text <> ${input.excludeRunId}
         AND r.status IN ('succeeded', 'failed', 'cancelled')
         AND (${input.issueId}::uuid IS NULL OR r.issue_id = ${input.issueId}::uuid)
         AND (${input.chatSessionId}::uuid IS NULL OR r.chat_session_id = ${input.chatSessionId}::uuid)
       ORDER BY r.created_at ASC, r.id ASC`;

   const runs: TranscriptRun[] = rows.map((row) => ({
      asked:
         (row.prompt as string | null) ??
         (row.instructions as string | null) ??
         `Work on ${(row.identifier as string | null) ?? 'the task'}: ${(row.title as string | null) ?? ''}`.trim(),
      output: (row.output as string | null) ?? null,
      summary: (row.summary as string | null) ?? null,
   }));
   return fitTranscript(runs, { maxMessages: input.maxMessages, maxChars: input.maxChars });
}

/** Earlier runs, oldest first, as the messages that fit the budget, the newest kept first. */
export function fitTranscript(
   runs: readonly TranscriptRun[],
   options: { maxMessages?: number | undefined; maxChars?: number | undefined } = {}
): TranscriptMessage[] {
   const messages: TranscriptMessage[] = [];
   runs.forEach((run, index) => {
      const newest = index === runs.length - 1;
      messages.push({ role: 'user', text: head(run.asked, newest ? NEWEST_ASKED_CHARS : OLDER_ASKED_CHARS) });
      const output = (run.output ?? '').trim();
      const summary = (run.summary ?? '').trim();
      const said = newest ? output || summary : summary || output;
      if (said !== '') messages.push({ role: 'assistant', text: said });
   });

   const maxMessages = options.maxMessages ?? TRANSCRIPT_MESSAGES;
   const maxChars = options.maxChars ?? TRANSCRIPT_CHARS;
   const kept: TranscriptMessage[] = [];
   let chars = 0;
   for (let i = messages.length - 1; i >= 0 && kept.length < maxMessages; i -= 1) {
      const message = messages[i]!;
      const room = maxChars - chars;
      if (message.text.length <= room) {
         chars += message.text.length;
         kept.unshift(message);
         continue;
      }
      // The end of an answer is its conclusion; the start of a question is the
      // question. An answer that is cut keeps room for the question it answers.
      const question = message.role === 'assistant' ? messages[i - 1] : undefined;
      const asked = question ? Math.min(question.text.length, Math.max(MIN_CUT_CHARS, Math.floor(room / 5))) : 0;
      if (room - asked >= MIN_CUT_CHARS) {
         if (message.role === 'assistant') {
            kept.unshift({ role: 'assistant', text: tail(message.text, room - asked) });
            if (question) kept.unshift({ role: 'user', text: head(question.text, asked) });
         } else {
            kept.unshift({ role: 'user', text: head(message.text, room) });
         }
      }
      break;
   }
   // A conversation opens on what was asked: an answer whose question was cut off is dropped.
   while (kept[0]?.role === 'assistant') kept.shift();
   return kept;
}

function head(text: string, max: number): string {
   return text.length <= max ? text : `${text.slice(0, Math.max(0, max - CUT.length - 1))}\n${CUT}`;
}

function tail(text: string, max: number): string {
   return text.length <= max ? text : `${CUT}\n${text.slice(text.length - Math.max(0, max - CUT.length - 1))}`;
}
