// B-854: the NARROW clear for a stale "waiting on you" flag left on a closed question.
//
// Shared core for the MCP tool `clear_answered_question_pause` and the CLI
// `harmony pause clear-answered --task <ticket>`. It calls harmony-web's `ack_awaiting_pause` RPC with
// the expected reason FIXED to 'elicitation-round': no input can make it clear any other kind of pause
// (a brief, a release approval, a review). The general RPC is deliberately not exposed to agents.
//
// The database decides: it clears the flag only when the round's exchange is already closed and no
// active brief owns the pause. It needs harmony-web's B-854 migration, which allow-lists
// 'elicitation-round' for the RPC; before it, the RPC answers 'reason-not-allow-listed'.

import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveTaskId } from './resolve-task-id.js';
import { ELICITATION_ROUND_REASON } from './elicitation.js';

export interface ClearAnsweredQuestionPauseArgs {
  task_id: string;
}

export interface ClearAnsweredQuestionPauseResult {
  task_id: string;
  cleared: boolean;
  /** The RPC's refusal reason, when it refused. */
  reason?: string;
  message: string;
}

const REFUSALS: Record<string, string> = {
  'exchange-still-active': 'The question is still open — answer it instead.',
  'reason-not-allow-listed':
    "Not available on this environment yet: it needs harmony-web's B-854 migration (production gets it at the next promote).",
  'reason-mismatch': 'This ticket is not waiting on a closed question.',
  'not-awaiting': 'This ticket is not waiting on a closed question.',
  'active-brief-present': 'An active brief owns this pause; resolve the brief.',
};

/** Map the RPC's jsonb result to the tool's outcome. Exported for the mapping tests. */
export function mapAckResult(taskId: string, data: unknown): ClearAnsweredQuestionPauseResult {
  const row = (typeof data === 'object' && data !== null ? data : {}) as { acked?: unknown; reason?: unknown };
  if (row.acked === true) {
    return { task_id: taskId, cleared: true, message: "Cleared: the ticket no longer claims it is waiting on you." };
  }
  const reason = typeof row.reason === 'string' ? row.reason : 'unknown';
  return {
    task_id: taskId,
    cleared: false,
    reason,
    message: REFUSALS[reason] ?? `Not cleared (${reason}).`,
  };
}

export async function clearAnsweredQuestionPause(
  client: SupabaseClient,
  projectId: string,
  args: ClearAnsweredQuestionPauseArgs,
): Promise<ClearAnsweredQuestionPauseResult> {
  if (!args || !args.task_id) throw new Error('task_id is required');
  const taskId = await resolveTaskId(client, projectId, args.task_id);
  // Only `task_id` is read from the caller; the expected reason is a constant.
  const { data, error } = await client.rpc('ack_awaiting_pause', {
    task_id: taskId,
    expected_reason: ELICITATION_ROUND_REASON,
  });
  if (error) throw new Error(`clear_answered_question_pause failed: ${error.message}`);
  return mapAckResult(taskId, data);
}

export const clearAnsweredQuestionPauseTool = {
  name: 'clear_answered_question_pause',
  description:
    "Clear a ticket's \"waiting on you\" flag when the question it names is already closed (B-854) — the stale flag an elicitation round left behind after its exchange was concluded. It cannot clear any other kind of pause: a brief, a release approval or a review keeps its flag. Returns { cleared, reason?, message }; when the question is still open it refuses and says to answer it instead, and when an active brief owns the pause it says to resolve the brief.",
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: { type: 'string', description: 'The ticket — UUID, task number, or visual ID (e.g., B-43)' },
    },
    required: ['task_id'],
  },
};
