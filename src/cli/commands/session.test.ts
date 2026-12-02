// B-1527: `harmony session resume-guard` and `harmony session skip-note` — both best effort, both exit 0.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type MockInstance } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, appendFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { registerSessionCommands, skipNoteText } from './session.js';
import { DEFAULT_SESSION_SCAN_BYTES, scanSessionSince } from '../../tools/session-context.js';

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

// B-1534: prompt-choice, record-injection, injections — all exit 0.
describe('harmony session prompt-choice / record-injection / injections (B-1534)', () => {
  const PROMPT = '/harmony-plugin:harmony-conduct B-9999 --one-shot';
  function pluginDir(): string {
    const d = mkdtempSync(join(tmpdir(), 'b1534-cli-plugin-'));
    dirs.push(d);
    mkdirSync(join(d, '.claude-plugin'));
    mkdirSync(join(d, 'skills', 'harmony-conduct'), { recursive: true });
    writeFileSync(join(d, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.0.0' }));
    writeFileSync(join(d, 'skills', 'harmony-conduct', 'SKILL.md'), '# conduct\n');
    return d;
  }
  function transcript(lines: object[]): string {
    const d = mkdtempSync(join(tmpdir(), 'b1534-cli-proj-'));
    dirs.push(d);
    const p = join(d, 'abc.jsonl');
    writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return p;
  }
  const injection = {
    type: 'user',
    isMeta: true,
    message: { content: 'Base directory for this skill: /p/skills/harmony-conduct\nbody' },
  };

  it('prompt-choice cold prints one full JSON line', async () => {
    expect(await run(['session', 'prompt-choice', '--prompt', PROMPT, '--plugin-dir', pluginDir(), '--invocation', 'cold'])).toBe(0);
    expect(JSON.parse(out())).toEqual({ prompt_kind: 'full', reason: 'new-session', prompt: PROMPT });
  });

  it('record-injection then prompt-choice resume → continuation', async () => {
    const p = pluginDir();
    const s = transcript([injection]);
    expect(
      await run(['session', 'record-injection', '--prompt', PROMPT, '--plugin-dir', p, '--session-file', s, '--offset', '0']),
    ).toBe(0);
    expect(err()).toBe('');
    expect(existsSync(s.replace(/\.jsonl$/, '.harmony-injection.json'))).toBe(true);
    expect(
      await run(['session', 'prompt-choice', '--prompt', PROMPT, '--plugin-dir', p, '--invocation', 'resume', '--session-file', s]),
    ).toBe(0);
    const c = JSON.parse(out());
    expect(c.prompt_kind).toBe('continuation');
    expect(c.reason).toBe('resumed-session-holds-current-instructions');
    expect(c.prompt).toContain('ARGUMENTS: B-9999 --one-shot.');
  });

  it('record-injection failure prints one stderr line and exits 0', async () => {
    expect(
      await run([
        'session', 'record-injection', '--prompt', PROMPT, '--plugin-dir', pluginDir(),
        '--session-file', '/nonexistent/b1534/s.jsonl', '--offset', '0',
      ]),
    ).toBe(0);
    expect(err()).toMatch(/^B-1534: could not write the injection marker \(.+\); the next resume re-sends the full skill\.\n$/);
  });

  it('injections counts, and reports unreadable for a missing file', async () => {
    expect(await run(['session', 'injections', transcript([injection, { type: 'system', subtype: 'compact_boundary' }])])).toBe(0);
    expect(out()).toBe('injections=1 compacted_after_injection=true');
    logSpy.mockClear();
    expect(await run(['session', 'injections', '/nonexistent/b1534/s.jsonl'])).toBe(0);
    expect(out()).toBe('unreadable missing-file');
  });

  it('injections reads the whole file: an injection beyond the default 64 MiB scan bound is counted', async () => {
    const d = mkdtempSync(join(tmpdir(), 'b1534-cli-big-'));
    dirs.push(d);
    const p = join(d, 'big.jsonl');
    // ~65 MiB of ordinary records BEFORE the injection, so a default-bounded forward read stops first.
    const pad = JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(1000) } }) + '\n';
    const block = pad.repeat(Math.ceil((1024 * 1024) / pad.length));
    writeFileSync(p, '');
    for (let i = 0; i < 65; i++) appendFileSync(p, block);
    appendFileSync(p, JSON.stringify(injection) + '\n' + JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n');
    expect(statSync(p).size).toBeGreaterThan(DEFAULT_SESSION_SCAN_BYTES);
    // The default bound cuts this file off; the CLI does not.
    expect(scanSessionSince(p, 0)).toEqual({ status: 'unreadable', reason: 'scan-bound' });
    expect(await run(['session', 'injections', p])).toBe(0);
    expect(out()).toBe('injections=1 compacted_after_injection=true');
  }, 30000);
});
