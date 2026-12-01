// B-854: the narrow clear always sends expected_reason 'elicitation-round' and maps every RPC outcome.
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { clearAnsweredQuestionPause, clearAnsweredQuestionPauseTool, mapAckResult } from './answered-question-pause.js';
import { handleToolCall } from './index.js';

vi.mock('./resolve-task-id.js', () => ({
  resolveTaskId: vi.fn(async () => '44444444-4444-4444-8444-444444444444'),
}));

const UUID = '44444444-4444-4444-8444-444444444444';

function rpcClient(result: { data: unknown; error?: unknown }) {
  const rpc = vi.fn(async () => ({ error: null, ...result }));
  return { client: { rpc } as unknown as SupabaseClient, rpc };
}

describe('clear_answered_question_pause outcome mapping', () => {
  it('acked → cleared', async () => {
    const { client, rpc } = rpcClient({ data: { acked: true, task_id: UUID, reason: 'elicitation-round' } });
    const out = await clearAnsweredQuestionPause(client, 'p', { task_id: 'B-9' });
    expect(rpc).toHaveBeenCalledWith('ack_awaiting_pause', { task_id: UUID, expected_reason: 'elicitation-round' });
    expect(out).toEqual({ task_id: UUID, cleared: true, message: expect.stringMatching(/^Cleared/) });
  });

  const cases: Array<[string, RegExp]> = [
    ['exchange-still-active', /question is still open — answer it instead/],
    ['reason-not-allow-listed', /not available on this environment yet: it needs harmony-web's B-854 migration \(production gets it at the next promote\)/i],
    ['reason-mismatch', /not waiting on a closed question/],
    ['not-awaiting', /not waiting on a closed question/],
    ['active-brief-present', /an active brief owns this pause; resolve the brief/i],
  ];
  for (const [reason, message] of cases) {
    it(`${reason} → not cleared, with its message`, async () => {
      const { client } = rpcClient({ data: { acked: false, reason } });
      const out = await clearAnsweredQuestionPause(client, 'p', { task_id: 'B-9' });
      expect(out.cleared).toBe(false);
      expect(out.reason).toBe(reason);
      expect(out.message).toMatch(message);
    });
  }

  it('an unknown refusal is reported, never as cleared', () => {
    expect(mapAckResult(UUID, { acked: false, reason: 'something-new' })).toEqual({
      task_id: UUID, cleared: false, reason: 'something-new', message: 'Not cleared (something-new).',
    });
    expect(mapAckResult(UUID, null).cleared).toBe(false);
  });

  it('an RPC error throws', async () => {
    const { client } = rpcClient({ data: null, error: { message: 'boom' } });
    await expect(clearAnsweredQuestionPause(client, 'p', { task_id: 'B-9' })).rejects.toThrow(/boom/);
  });

  it('requires task_id', async () => {
    const { client, rpc } = rpcClient({ data: null });
    await expect(clearAnsweredQuestionPause(client, 'p', { task_id: '' })).rejects.toThrow(/task_id is required/);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('no input can change the expected reason', () => {
  it('the schema exposes task_id only', () => {
    expect(Object.keys(clearAnsweredQuestionPauseTool.inputSchema.properties)).toEqual(['task_id']);
  });

  it('extra args (expected_reason, reason) are ignored by the handler', async () => {
    const { client, rpc } = rpcClient({ data: { acked: false, reason: 'reason-mismatch' } });
    await clearAnsweredQuestionPause(client, 'p', {
      task_id: 'B-9', expected_reason: 'release-approval-pending', reason: 'plan-draft',
    } as never);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('ack_awaiting_pause', { task_id: UUID, expected_reason: 'elicitation-round' });
  });

  it('extra args through the MCP dispatch are ignored too', async () => {
    const { client, rpc } = rpcClient({ data: { acked: true } });
    await handleToolCall('clear_answered_question_pause', {
      task_id: 'B-9', expected_reason: 'release-approval-pending',
    }, client, 'p', 'u');
    expect(rpc).toHaveBeenCalledWith('ack_awaiting_pause', { task_id: UUID, expected_reason: 'elicitation-round' });
  });
});
