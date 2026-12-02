// B-1527: `harmony session resume-guard` and `harmony session skip-note` — both best effort, both exit 0.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type MockInstance } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { registerSessionCommands, skipNoteText } from './session.js';

const authMock = vi.hoisted(() => ({ getAuthenticatedContext: vi.fn() }));
vi.mock('../auth.js', () => authMock);
const commentsMock = vi.hoisted(() => ({ addComment: vi.fn() }));
vi.mock('../../tools/comments.js', () => commentsMock);

class ExitSentinel extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

const run = async (argv: string[]): Promise<number> => {
  const program = new Command();
  program.name('harmony').option('--json', '', false);
  registerSessionCommands(program);
  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (e) {
    if (e instanceof ExitSentinel) return e.code;
    throw e;
  }
  return -1;
};

let logSpy: MockInstance;
let stderrSpy: MockInstance;
let exitSpy: MockInstance;
const dirs: string[] = [];

function session(tokens: number): string {
  const d = mkdtempSync(join(tmpdir(), 'b1527-cli-'));
  dirs.push(d);
  const p = join(d, 's.jsonl');
  writeFileSync(
    p,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: { model: 'm', usage: { input_tokens: 0, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0, output_tokens: 1 } },
    }) + '\n',
  );
  return p;
}

const out = () => logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
const err = () => stderrSpy.mock.calls.map((c) => String(c[0])).join('');

beforeEach(() => {
  vi.stubEnv('HARMONY_RUN_CONFIG_PATH', '');
  vi.stubEnv('HARMONY_RUN_CONFIG_JSON', '');
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitSentinel(code ?? 0);
  }) as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  authMock.getAuthenticatedContext.mockReset();
  commentsMock.addComment.mockReset();
  logSpy.mockRestore();
  stderrSpy.mockRestore();
  exitSpy.mockRestore();
});

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('harmony session resume-guard (B-1527)', () => {
  it('prints skip with tokens, ceiling and source above the default ceiling', async () => {
    expect(await run(['session', 'resume-guard', session(480_000), '--path', 'cross-conduction'])).toBe(0);
    expect(out()).toBe('skip 480000 400000 default');
    expect(err()).toContain('cross-conduction');
    expect(err()).toContain('480000 tokens');
    expect(err()).toContain('ceiling 400000 (default)');
  });

  it('prints resume below the ceiling', async () => {
    expect(await run(['session', 'resume-guard', session(100_000)])).toBe(0);
    expect(out()).toBe('resume');
    expect(err()).toContain('same-conduction');
  });

  it('honours a run override', async () => {
    vi.stubEnv('HARMONY_RUN_CONFIG_JSON', Buffer.from(JSON.stringify({ session_resume: { enabled: true, max_context_tokens: 50_000 } })).toString('base64'));
    expect(await run(['session', 'resume-guard', session(100_000)])).toBe(0);
    expect(out()).toBe('skip 100000 50000 run-override');
  });

  it('prints resume and exits 0 on a missing file', async () => {
    expect(await run(['session', 'resume-guard', '/nonexistent/b1527.jsonl'])).toBe(0);
    expect(out()).toBe('resume');
    expect(err()).toContain('unmeasured (missing-file)');
  });

  it('exits 0 on a bad run_config, using the default with a warning', async () => {
    vi.stubEnv('HARMONY_RUN_CONFIG_JSON', Buffer.from('not json').toString('base64'));
    expect(await run(['session', 'resume-guard', session(480_000)])).toBe(0);
    expect(out()).toBe('skip 480000 400000 default');
    expect(err()).toContain('warning: run_config unreadable');
  });
});

describe('harmony session skip-note (B-1527)', () => {
  it('words the note with K-rounded tokens and the ceiling source', () => {
    expect(skipNoteText({ path: 'cross-conduction', tokens: 480_400, ceiling: 400_000, source: 'default' })).toBe(
      "Session resume skipped (cross-conduction): the prior session's context was 480K tokens, over the 400K ceiling (default). This leg started fresh from the ticket.",
    );
    expect(skipNoteText({ path: 'same-conduction', tokens: 251_600, ceiling: 250_000, source: 'run-override' })).toContain(
      '252K tokens, over the 250K ceiling (run override)',
    );
  });

  it('posts one comment through addComment', async () => {
    authMock.getAuthenticatedContext.mockResolvedValue({ client: {}, projectId: 'p', userId: 'u' });
    commentsMock.addComment.mockResolvedValue({});
    const code = await run(['session', 'skip-note', '--ticket', 'DEMO-7', '--tokens', '480000', '--ceiling', '400000', '--source', 'default', '--path', 'same-conduction']);
    expect(code).toBe(0);
    expect(commentsMock.addComment).toHaveBeenCalledTimes(1);
    expect(commentsMock.addComment.mock.calls[0][3]).toEqual({
      task_id: 'DEMO-7',
      content: "Session resume skipped (same-conduction): the prior session's context was 480K tokens, over the 400K ceiling (default). This leg started fresh from the ticket.",
    });
  });

  it('tolerates a failed post: one stderr line, exit 0', async () => {
    authMock.getAuthenticatedContext.mockRejectedValue(new Error('no login'));
    const code = await run(['session', 'skip-note', '--ticket', 'DEMO-7', '--tokens', '480000', '--ceiling', '400000']);
    expect(code).toBe(0);
    expect(err()).toContain('could not comment on DEMO-7 (no login)');
  });
});

describe('harmony session context (B-1528)', () => {
  const at = (timestamp: string, cacheRead: number) => ({
    type: 'assistant',
    isSidechain: false,
    timestamp,
    message: { model: 'm', usage: { input_tokens: 0, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: 1 } },
  });
  function resumed(): string {
    const d = mkdtempSync(join(tmpdir(), 'b1528-cli-'));
    dirs.push(d);
    const p = join(d, 's.jsonl');
    writeFileSync(
      p,
      [at('2026-11-30T11:00:00.000Z', 90_000), at('2026-11-30T12:00:01.000Z', 95_000), at('2026-11-30T12:30:00.000Z', 140_000)]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    );
    return p;
  }

  it('prints one JSON line with the exit read and a null entry without --since; exits 0', async () => {
    expect(await run(['session', 'context', resumed()])).toBe(0);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out())).toEqual({
      exit: { status: 'measured', tokens: 140_000, timestamp: '2026-11-30T12:30:00.000Z' },
      entry: null,
    });
  });

  it('adds the entry read with --since', async () => {
    expect(await run(['session', 'context', resumed(), '--since', '2026-11-30T12:00:00.000Z'])).toBe(0);
    expect(JSON.parse(out())).toEqual({
      exit: { status: 'measured', tokens: 140_000, timestamp: '2026-11-30T12:30:00.000Z' },
      entry: { status: 'measured', tokens: 95_000, timestamp: '2026-11-30T12:00:01.000Z' },
    });
  });

  it('reports unmeasured (still exit 0) for a missing file', async () => {
    expect(await run(['session', 'context', '/nonexistent/b1528/s.jsonl', '--since', '2026-11-30T12:00:00.000Z'])).toBe(0);
    expect(JSON.parse(out())).toEqual({
      exit: { status: 'unmeasured', reason: 'missing-file' },
      entry: { status: 'unmeasured', reason: 'missing-file' },
    });
  });
});
