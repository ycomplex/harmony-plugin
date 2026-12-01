// B-854: a ticket stops claiming it needs you once you've answered. A round raises the task's flag
// with a ref built by `elicitationRoundRef`; conclude_elicitation lowers it only while it still names
// that exchange (`refNamesExchange`, evaluated as a database filter). These tests pin the builder, the
// predicate and the filter together, so they cannot drift apart.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memorySupabase, type MemoryDb, type Row } from './__fixtures__/memory-supabase.js';
import {
  concludeElicitation,
  elicitationRoundRef,
  fileElicitationRound,
  refNamesExchange,
  ELICITATION_ROUND_REASON,
} from './elicitation.js';

const TASK = '33333333-3333-4333-8333-333333333333';
const q = { id: 'q1', stakes: 'low' as const, kind: 'open' as const, text: 'Which way?' };

function board(trigger: string, task: Row = {}, exchange: Row = {}): MemoryDb {
  return memorySupabase({
    tasks: [{ id: TASK, awaiting_human_input: false, awaiting_human_reason: null, awaiting_human_ref: null, ...task }],
    elicitation_exchanges: [
      { id: 'ex-1', task_id: TASK, trigger, gate: 'building', status: 'active', rounds: [], ...exchange },
    ],
  });
}

const flagOf = (db: MemoryDb) => {
  const t = db.tables.tasks[0];
  return { input: t.awaiting_human_input, reason: t.awaiting_human_reason, ref: t.awaiting_human_ref };
};

/** compose_brief's flag write (src/tools/briefs.ts, composeBrief's tail), replayed on the fixture. */
async function composeBriefFlag(db: MemoryDb, reason: string, briefId: string): Promise<void> {
  const { error } = await db.client
    .from('tasks')
    .update({ awaiting_human_input: true, awaiting_human_reason: reason, awaiting_human_ref: { type: 'brief', id: briefId } })
    .eq('id', TASK);
  if (error) throw new Error(String(error));
}

beforeEach(() => vi.stubEnv('HARMONY_CONDUCTION_ID', ''));
afterEach(() => vi.unstubAllEnvs());

describe('(a) the predicate accepts exactly what the builder writes', () => {
  const ref = elicitationRoundRef({ exchange_id: 'ex-1', round: 2, gate: 'clarifying' });

  it('builds the historical ref shape', () => {
    expect(ref).toEqual({ kind: 'elicitation', exchange_id: 'ex-1', round: 2, gate: 'clarifying' });
    expect(elicitationRoundRef({ exchange_id: 'ex-1', round: 1, incident: 'credential-exposure', extra: { incident: 'credential-exposure' } })).toEqual({
      kind: 'elicitation', exchange_id: 'ex-1', round: 1, gate: null, incident: 'credential-exposure',
    });
  });

  it('accepts the built ref under the round reason', () => {
    expect(refNamesExchange(ELICITATION_ROUND_REASON, ref, 'ex-1')).toBe(true);
  });

  it('rejects another exchange id, another reason, a brief-shaped ref, and no ref', () => {
    expect(refNamesExchange(ELICITATION_ROUND_REASON, ref, 'ex-2')).toBe(false);
    expect(refNamesExchange('plan-draft', ref, 'ex-1')).toBe(false);
    expect(refNamesExchange(ELICITATION_ROUND_REASON, { type: 'brief', id: 'ex-1' }, 'ex-1')).toBe(false);
    expect(refNamesExchange(ELICITATION_ROUND_REASON, null, 'ex-1')).toBe(false);
  });

  it('the ref a real filed round writes satisfies the predicate', async () => {
    const db = board('worker-question');
    await fileElicitationRound(db.client, 'p', { exchange_id: 'ex-1', context_line: 'c', questions: [q] });
    const f = flagOf(db);
    expect(f.input).toBe(true);
    expect(refNamesExchange(f.reason, f.ref, 'ex-1')).toBe(true);
  });
});

describe('round answered in the terminal, then concluded: the flag comes down', () => {
  for (const trigger of ['worker-question', 'inception-semantics']) {
    it(`(${trigger === 'worker-question' ? 'b' : 'c'}) ${trigger}: converged with prior_answers lowers it`, async () => {
      const db = board(trigger);
      await fileElicitationRound(db.client, 'p', { exchange_id: 'ex-1', context_line: 'c', questions: [q] });
      expect(flagOf(db).input).toBe(true);
      await concludeElicitation(db.client, 'p', {
        exchange_id: 'ex-1', outcome: 'converged', prior_answers: { q1: { verb: 'answer', text: 'this way' } },
      });
      expect(db.tables.elicitation_exchanges[0].status).toBe('converged');
      expect(flagOf(db)).toEqual({ input: false, reason: null, ref: null });
    });
  }

  it("lowers it for 'force-quit' and 'abandoned' too", async () => {
    for (const outcome of ['force-quit', 'abandoned'] as const) {
      const db = board('worker-question');
      await fileElicitationRound(db.client, 'p', { exchange_id: 'ex-1', context_line: 'c', questions: [q] });
      await concludeElicitation(db.client, 'p', { exchange_id: 'ex-1', outcome });
      expect(flagOf(db).input).toBe(false);
    }
  });
});

describe('(d) round → conclude → compose_brief: the brief raises the flag afresh', () => {
  it('ends with the flag up under the brief reason, and a re-issued conclude leaves it there', async () => {
    const db = board('pre-draft-clarify', {}, { gate: 'clarifying' });
    await fileElicitationRound(db.client, 'p', { exchange_id: 'ex-1', context_line: 'c', questions: [q] });
    await concludeElicitation(db.client, 'p', {
      exchange_id: 'ex-1', outcome: 'converged', prior_answers: { q1: { verb: 'answer', text: 'x' } },
    });
    // If conclude's filter and the round's ref drift apart, the flag is still up here: this fails.
    expect(flagOf(db).input).toBe(false);
    await composeBriefFlag(db, 'clarification-draft', 'brief-9');
    expect(flagOf(db)).toEqual({ input: true, reason: 'clarification-draft', ref: { type: 'brief', id: 'brief-9' } });
    // The idempotent re-issue writes nothing.
    await concludeElicitation(db.client, 'p', { exchange_id: 'ex-1', outcome: 'converged' });
    expect(flagOf(db)).toEqual({ input: true, reason: 'clarification-draft', ref: { type: 'brief', id: 'brief-9' } });
  });
});

describe('(e) a flag raised for a different pause is never touched', () => {
  it('a brief pause stays up', async () => {
    const db = board('worker-question', {
      awaiting_human_input: true, awaiting_human_reason: 'plan-draft', awaiting_human_ref: { type: 'brief', id: 'ex-1' },
    });
    await concludeElicitation(db.client, 'p', { exchange_id: 'ex-1', outcome: 'converged' });
    expect(flagOf(db)).toEqual({ input: true, reason: 'plan-draft', ref: { type: 'brief', id: 'ex-1' } });
  });

  it("another exchange's round stays up", async () => {
    const other = elicitationRoundRef({ exchange_id: 'ex-2', round: 1, gate: 'building' });
    const db = board('worker-question', {
      awaiting_human_input: true, awaiting_human_reason: ELICITATION_ROUND_REASON, awaiting_human_ref: other,
    });
    await concludeElicitation(db.client, 'p', { exchange_id: 'ex-1', outcome: 'converged' });
    expect(flagOf(db)).toEqual({ input: true, reason: ELICITATION_ROUND_REASON, ref: other });
  });
});

describe('(f) an incident flag comes down only once a human answered', () => {
  const incidentQ = { id: 'release', stakes: 'load-bearing' as const, kind: 'open' as const, text: 'Rotate it.' };

  async function raised(): Promise<MemoryDb> {
    const db = board('incident');
    await fileElicitationRound(
      db.client, 'p',
      { exchange_id: 'ex-1', context_line: 'Incident', questions: [incidentQ] },
      { refExtra: { incident: 'credential-exposure' } },
    );
    expect(flagOf(db).ref).toEqual(expect.objectContaining({ incident: 'credential-exposure' }));
    return db;
  }

  it('unanswered, concluded from a non-worker context: the flag stays up', async () => {
    const db = await raised();
    await concludeElicitation(db.client, 'p', { exchange_id: 'ex-1', outcome: 'abandoned' });
    expect(db.tables.elicitation_exchanges[0].status).toBe('abandoned');
    expect(flagOf(db).input).toBe(true);
    expect(flagOf(db).reason).toBe(ELICITATION_ROUND_REASON);
  });

  it('answered (through prior_answers from a non-worker context): the flag comes down', async () => {
    const db = await raised();
    await concludeElicitation(db.client, 'p', {
      exchange_id: 'ex-1', outcome: 'converged', prior_answers: { release: { verb: 'answer', text: 'resume' } },
    });
    expect(flagOf(db)).toEqual({ input: false, reason: null, ref: null });
  });
});
