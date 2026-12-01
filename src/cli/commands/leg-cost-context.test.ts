// B-1528: `harmony leg-cost record` stores the invocation's context size beside its cost — exit from
// the Claude transcript's last main turn, entry (a resumed invocation only) from its first main turn
// at or after --started-at. Driven through the real command with a fixture transcript under a
// temporary HOME; only the board write, the auth and the catalog price read are stubbed.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Command } from 'commander';

const recordLegCost = vi.fn(async (..._a: unknown[]) => true);
vi.mock('../../tools/leg-cost-record.js', () => ({
  recordLegCost: (...a: unknown[]) => recordLegCost(...a),
  resolveLegCostContext: async () => ({ task_id: 'task-1', workflow_state: 'building', workflow_activity: null }),
  sumPriorSessionUsage: async () => null,
  ownUsageDelta: (c: unknown) => c,
}));
vi.mock('../auth.js', () => ({ getAuthenticatedContext: async () => ({ client: {} }) }));
vi.mock('../../tools/catalog-pricing.js', () => ({ fetchCatalogPrice: async () => null }));

const { registerLegCostCommands, locateClaudeTranscript, resolveContextTokens } = await import('./leg-cost.js');

const SESSION_ID = 'a1b2c3d4-1528-4000-8000-00000000c0de';
const STARTED_AT = '2026-11-30T12:00:00.000Z';
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const turn = (timestamp: string, cacheRead: number) => ({
  type: 'assistant',
  isSidechain: false,
  timestamp,
  message: { model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: 3 } },
});

/** A temporary HOME holding `.claude/projects/<slug>/<SESSION_ID>.jsonl` for an invented pilot project. */
function homeWithTranscript(lines: object[] = [
  turn('2026-11-30T11:00:00.000Z', 100_000),
  turn('2026-11-30T12:00:05.000Z', 120_000),
  turn('2026-11-30T12:20:00.000Z', 180_000),
]): { home: string; transcript: string } {
  const home = mkdtempSync(join(tmpdir(), 'b1528-home-'));
  dirs.push(home);
  mkdirSync(join(home, '.claude/projects/-workspace-pilot-orchard'), { recursive: true });
  mkdirSync(join(home, '.claude/projects/-workspace-other'), { recursive: true });
  const transcript = join(home, '.claude/projects/-workspace-pilot-orchard', `${SESSION_ID}.jsonl`);
  writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { home, transcript };
}

function capture(sessionId: string | null = SESSION_ID): string {
  const d = mkdtempSync(join(tmpdir(), 'b1528-cap-'));
  dirs.push(d);
  const p = join(d, 'out.json');
  writeFileSync(
    p,
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      ...(sessionId ? { session_id: sessionId } : {}),
      total_cost_usd: 0.5,
      usage: { input_tokens: 10, output_tokens: 3 },
    }),
  );
  return p;
}

const saved: Record<string, string | undefined> = {};
function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  recordLegCost.mockClear();
  setEnv({ HARMONY_RUN_CONFIG_JSON: undefined, HARMONY_RUN_CONFIG_PATH: undefined, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-fixture' });
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete saved[k];
  }
});

async function record(args: string[]): Promise<Record<string, unknown>> {
  const program = new Command();
  program.exitOverride();
  registerLegCostCommands(program);
  await program.parseAsync(['node', 'harmony', 'leg-cost', 'record', '--gate', 'build', '--leg-key', 'leg-1', '--conduction-id', 'cond-1', ...args]);
  expect(recordLegCost).toHaveBeenCalledTimes(1);
  return (recordLegCost.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
}

describe('harmony leg-cost record — B-1528 context size', () => {
  it('records the exit context from the transcript found under $HOME/.claude/projects', async () => {
    const { home } = homeWithTranscript();
    setEnv({ HOME: home });
    const row = await record(['--file', capture()]);
    expect(row).toMatchObject({ session_id: SESSION_ID, total_cost_usd: 0.5, context_exit_tokens: 180_010, context_entry_tokens: null });
  });

  it('with --resumed --started-at, records the entry context (first main turn at or after the start)', async () => {
    const { home } = homeWithTranscript();
    setEnv({ HOME: home });
    const row = await record(['--file', capture(), '--resumed', '--started-at', STARTED_AT]);
    expect(row).toMatchObject({ context_entry_tokens: 120_010, context_exit_tokens: 180_010 });
  });

  it('without --resumed, entry is null even when --started-at is given', async () => {
    const { home } = homeWithTranscript();
    setEnv({ HOME: home });
    const row = await record(['--file', capture(), '--started-at', STARTED_AT]);
    expect(row).toMatchObject({ context_entry_tokens: null, context_exit_tokens: 180_010 });
  });

  it('--transcript overrides the lookup', async () => {
    const { transcript } = homeWithTranscript();
    setEnv({ HOME: mkdtempSync(join(tmpdir(), 'b1528-empty-')) });
    const row = await record(['--file', capture(), '--transcript', transcript]);
    expect(row).toMatchObject({ context_exit_tokens: 180_010 });
  });

  it('no transcript on disk ⇒ both null, and the row is still recorded', async () => {
    setEnv({ HOME: mkdtempSync(join(tmpdir(), 'b1528-empty-')) });
    const row = await record(['--file', capture(), '--resumed', '--started-at', STARTED_AT]);
    expect(row).toMatchObject({ context_entry_tokens: null, context_exit_tokens: null, total_cost_usd: 0.5, cost_source: 'cli' });
  });

  it('no session id in the envelope ⇒ both null, and the row is still recorded', async () => {
    const { home } = homeWithTranscript();
    setEnv({ HOME: home });
    const row = await record(['--file', capture(null)]);
    expect(row).toMatchObject({ context_entry_tokens: null, context_exit_tokens: null, session_id: null });
  });

  it('a Codex invocation ⇒ both null, even with --resumed and a matching transcript, and the row is still recorded', async () => {
    const { home, transcript } = homeWithTranscript();
    setEnv({
      HOME: home,
      HARMONY_RUN_CONFIG_JSON: Buffer.from(JSON.stringify({ agent: { adapter: 'codex' } })).toString('base64'),
      HARMONY_CODEX_AUTH_FILE: '/home/worker/.codex-auth-src/auth.json',
    });
    const row = await record(['--file', capture(), '--resumed', '--started-at', STARTED_AT, '--transcript', transcript]);
    expect(row).toMatchObject({ runtime: 'codex', context_entry_tokens: null, context_exit_tokens: null });
  });

  it('a compacted exit ⇒ exit null (never 0)', async () => {
    const { home } = homeWithTranscript([
      turn('2026-11-30T12:00:05.000Z', 120_000),
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 120_010, postTokens: 9000 } },
    ]);
    setEnv({ HOME: home });
    const row = await record(['--file', capture(), '--resumed', '--started-at', STARTED_AT]);
    expect(row).toMatchObject({ context_entry_tokens: 120_010, context_exit_tokens: null });
  });
});

describe('locateClaudeTranscript / resolveContextTokens', () => {
  it('finds the session in any project directory, and refuses a non-plain id', () => {
    const { home, transcript } = homeWithTranscript();
    expect(locateClaudeTranscript(SESSION_ID, home)).toBe(transcript);
    expect(locateClaudeTranscript('../etc/passwd', home)).toBeNull();
    expect(locateClaudeTranscript('missing-session', home)).toBeNull();
    expect(locateClaudeTranscript(SESSION_ID, '/nonexistent/b1528')).toBeNull();
  });

  it('is null for a non-Claude runtime and never throws on a bad start', () => {
    const { home } = homeWithTranscript();
    expect(resolveContextTokens({ runtime: 'codex', sessionId: SESSION_ID, home })).toEqual({ context_entry_tokens: null, context_exit_tokens: null });
    expect(resolveContextTokens({ runtime: 'claude-code', sessionId: SESSION_ID, resumed: true, startedAt: '2026-11-30T12:00:00.%3NZ', home })).toEqual({
      context_entry_tokens: null,
      context_exit_tokens: 180_010,
    });
  });
});
