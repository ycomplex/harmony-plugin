// B-1527: measureSessionContext reads a Claude Code session JSONL from the end and reports the last
// main-conversation turn's context in tokens, a compaction, or why it could not measure.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, truncateSync, appendFileSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  measureSessionContext,
  measureSessionContextAtOrAfter,
  scanSessionSince,
  countConductInjections,
  UNBOUNDED_SCAN,
} from './session-context.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function file(lines: Array<object | string>): string {
  const d = mkdtempSync(join(tmpdir(), 'b1527-ctx-'));
  dirs.push(d);
  const p = join(d, 'session.jsonl');
  writeFileSync(p, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return p;
}

function turn(input: number, cacheRead: number, cacheCreate: number, extra: Record<string, unknown> = {}): object {
  return {
    type: 'assistant',
    isSidechain: false,
    timestamp: '2026-11-30T10:00:00.000Z',
    message: {
      model: 'claude-opus-5-5',
      usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate, output_tokens: 7 },
    },
    ...extra,
  };
}

const noise = [
  { type: 'attachment', content: 'x' },
  { type: 'api-request', id: 1 },
  { type: 'api-request-blob', blob: 'assistant' },
  { type: 'queue-operation' },
  { type: 'last-prompt' },
  { type: 'mode' },
  { type: 'permission-mode' },
  { type: 'ai-title', title: 't' },
  { type: 'user', message: { role: 'user', content: 'hello assistant' } },
];

describe('measureSessionContext (B-1527)', () => {
  it('measures the last main turn as input + cache_read + cache_creation', () => {
    const p = file([turn(1, 2, 3), turn(100, 200_000, 50)]);
    expect(measureSessionContext(p)).toEqual({ status: 'measured', tokens: 200_150, timestamp: '2026-11-30T10:00:00.000Z' });
  });

  it('skips a sidechain tail and falls back to the earlier main turn', () => {
    const p = file([turn(10, 1000, 0), turn(5, 900_000, 0, { isSidechain: true })]);
    expect(measureSessionContext(p)).toMatchObject({ status: 'measured', tokens: 1010 });
  });

  it('counts a turn whose isSidechain is absent as the main conversation', () => {
    const t = turn(1, 41_999, 0) as Record<string, unknown>;
    delete t.isSidechain;
    const p = file([turn(1, 1, 1), t]);
    expect(measureSessionContext(p)).toMatchObject({ status: 'measured', tokens: 42_000 });
  });

  it('skips a synthetic tail (never reports a zero read as measured)', () => {
    const synthetic = {
      type: 'assistant',
      message: { model: '<synthetic>', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
    };
    const p = file([turn(0, 300_000, 0), synthetic, { type: 'assistant', message: { model: 'm' } }]);
    expect(measureSessionContext(p)).toMatchObject({ status: 'measured', tokens: 300_000 });
  });

  it('reports a compaction after the last turn as compacted, carrying pre/post tokens', () => {
    const p = file([
      turn(0, 700_000, 0),
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 700_000, postTokens: 30_000 } },
      ...noise,
    ]);
    expect(measureSessionContext(p)).toEqual({ status: 'compacted', preTokens: 700_000, postTokens: 30_000 });
  });

  it('measures the turn when the compaction came BEFORE the last turn', () => {
    const p = file([
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 700_000, postTokens: 30_000 } },
      turn(0, 35_000, 0),
    ]);
    expect(measureSessionContext(p)).toMatchObject({ status: 'measured', tokens: 35_000 });
  });

  it('ignores noise record types and unparseable lines', () => {
    const p = file([turn(0, 123_000, 0), ...noise, 'not json {', ...noise]);
    expect(measureSessionContext(p)).toMatchObject({ status: 'measured', tokens: 123_000 });
  });

  it('finds the turn across several read chunks', () => {
    const p = file([turn(0, 77_000, 0), ...Array.from({ length: 200 }, () => noise).flat()]);
    expect(measureSessionContext(p, { chunkBytes: 97 })).toMatchObject({ status: 'measured', tokens: 77_000 });
  });

  it('is unmeasured on an empty file', () => {
    const p = file([]);
    writeFileSync(p, '');
    expect(measureSessionContext(p)).toEqual({ status: 'unmeasured', reason: 'empty-file' });
  });

  it('is unmeasured on a missing file', () => {
    expect(measureSessionContext('/nonexistent/b1527/session.jsonl')).toEqual({ status: 'unmeasured', reason: 'missing-file' });
  });

  it('is unmeasured on a garbage file', () => {
    const p = file(['garbage', '{"also":"no turn"}', '\u0000\u0001']);
    expect(measureSessionContext(p)).toEqual({ status: 'unmeasured', reason: 'no-qualifying-record' });
  });

  it('is unmeasured (scan-bound) when no turn lies within the scan bound', () => {
    const p = file([turn(0, 900_000, 0)]);
    // pad the end with a large sparse run of NULs (no newline, no record) beyond the bound
    const pad = 4096;
    appendFileSync(p, '\n');
    truncateSync(p, 2000 + pad);
    expect(measureSessionContext(p, { maxScanBytes: 1024, chunkBytes: 256 })).toEqual({ status: 'unmeasured', reason: 'scan-bound' });
  });
});

describe('measureSessionContextAtOrAfter — the B-1528 entry read', () => {
  const at = (iso: string, input: number, cacheRead: number, extra: Record<string, unknown> = {}) =>
    turn(input, cacheRead, 0, { timestamp: iso, ...extra });
  const SINCE = '2026-11-30T12:00:00.000Z';

  // A resumed session: turns before the resume boundary (the prior invocation), then the resumed
  // invocation's own records — a sidechain, a synthetic zero, a malformed line and a compaction
  // all land at or after the boundary before its first real main turn.
  const resumedSession = () =>
    file([
      at('2026-11-30T10:00:00.000Z', 5, 40_000),
      at('2026-11-30T11:59:59.999Z', 5, 150_000),
      { type: 'user', timestamp: '2026-11-30T12:00:00.500Z', message: { role: 'user', content: 'continue' } },
      at('2026-11-30T12:00:01.000Z', 1, 900_000, { isSidechain: true }),
      {
        type: 'assistant',
        timestamp: '2026-11-30T12:00:02.000Z',
        message: { model: '<synthetic>', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
      },
      'not json {"assistant"',
      { type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-30T12:00:03.000Z', compactMetadata: { preTokens: 150_000, postTokens: 20_000 } },
      at('2026-11-30T12:00:04.000Z', 10, 152_000),
      at('2026-11-30T12:30:00.000Z', 10, 190_000),
    ]);

  it('returns the FIRST qualifying main turn at or after since, skipping sidechain, synthetic, malformed and compaction', () => {
    expect(measureSessionContextAtOrAfter(resumedSession(), SINCE)).toEqual({
      status: 'measured',
      tokens: 152_010,
      timestamp: '2026-11-30T12:00:04.000Z',
    });
  });

  it('the exit read on the same file is the last turn', () => {
    expect(measureSessionContext(resumedSession())).toMatchObject({ status: 'measured', tokens: 190_010 });
  });

  it('includes a turn exactly AT since', () => {
    const p = file([at('2026-11-30T11:00:00.000Z', 0, 1000), at(SINCE, 0, 2000)]);
    expect(measureSessionContextAtOrAfter(p, SINCE)).toMatchObject({ status: 'measured', tokens: 2000 });
  });

  it('since after every record ⇒ unmeasured', () => {
    expect(measureSessionContextAtOrAfter(resumedSession(), '2026-12-01T00:00:00.000Z')).toEqual({
      status: 'unmeasured',
      reason: 'no-qualifying-record',
    });
  });

  it('skips records with a missing or unparseable timestamp', () => {
    const noTs = turn(0, 500_000, 0) as Record<string, unknown>;
    delete noTs.timestamp;
    const p = file([noTs, at('yesterday-ish', 0, 600_000), at('2026-11-30T13:00:00.000Z', 0, 3000)]);
    expect(measureSessionContextAtOrAfter(p, SINCE)).toMatchObject({ status: 'measured', tokens: 3000 });
  });

  it('is unmeasured on an invalid since, a missing file and an empty file', () => {
    expect(measureSessionContextAtOrAfter(resumedSession(), 'not-a-date')).toEqual({ status: 'unmeasured', reason: 'invalid-since' });
    expect(measureSessionContextAtOrAfter('/nonexistent/b1528/session.jsonl', SINCE)).toEqual({ status: 'unmeasured', reason: 'missing-file' });
    const p = file([]);
    writeFileSync(p, '');
    expect(measureSessionContextAtOrAfter(p, SINCE)).toEqual({ status: 'unmeasured', reason: 'empty-file' });
  });

  it('finds the turn across several read chunks, including a final line with no newline', () => {
    const p = file([...Array.from({ length: 100 }, () => noise).flat()]);
    appendFileSync(p, JSON.stringify(at('2026-11-30T12:10:00.000Z', 0, 64_000)));
    expect(measureSessionContextAtOrAfter(p, SINCE, { chunkBytes: 97 })).toMatchObject({ status: 'measured', tokens: 64_000 });
  });

  it('reads backward: finds the first turn at or after since when more than maxScanBytes of older records precede it', () => {
    // ~30 older qualifying turns plus noise before since, far more than the 2 KiB bound.
    const older = Array.from({ length: 30 }, (_, i) => [
      at(`2026-11-30T11:${String(i).padStart(2, '0')}:00.000Z`, 1, 100_000 + i),
      ...noise,
    ]).flat();
    const p = file([
      ...older,
      { type: 'user', timestamp: '2026-11-30T12:00:00.500Z', message: { role: 'user', content: 'continue' } },
      at('2026-11-30T12:00:04.000Z', 10, 152_000),
      at('2026-11-30T12:10:00.000Z', 10, 170_000),
      at('2026-11-30T12:30:00.000Z', 10, 190_000),
    ]);
    const opts = { maxScanBytes: 2048, chunkBytes: 256 };
    expect(readFileSync(p).length).toBeGreaterThan(4 * opts.maxScanBytes);
    expect(measureSessionContextAtOrAfter(p, SINCE, opts)).toEqual({
      status: 'measured',
      tokens: 152_010,
      timestamp: '2026-11-30T12:00:04.000Z',
    });
  });

  it('is unmeasured (scan-bound), not the earliest turn seen, when the bound is reached while every turn seen is at or after since', () => {
    // The invocation alone wrote more than the bound: a before-since turn exists, but only past it.
    const p = file([
      at('2026-11-30T11:00:00.000Z', 0, 1000),
      ...Array.from({ length: 30 }, (_, i) => [at(`2026-11-30T12:${String(i + 1).padStart(2, '0')}:00.000Z`, 0, 50_000 + i), ...noise]).flat(),
    ]);
    const opts = { maxScanBytes: 1024, chunkBytes: 256 };
    expect(measureSessionContextAtOrAfter(p, SINCE, opts)).toEqual({ status: 'unmeasured', reason: 'scan-bound' });
    // Unbounded, the same file measures its first at-or-after turn.
    expect(measureSessionContextAtOrAfter(p, SINCE)).toMatchObject({ status: 'measured', tokens: 50_000, timestamp: '2026-11-30T12:01:00.000Z' });
  });

  it('stops at a qualifying turn before since even when the resumed turns span several chunks', () => {
    const p = file([
      at('2026-11-30T10:00:00.000Z', 0, 7),
      at('2026-11-30T11:00:00.000Z', 0, 1000),
      ...noise,
      at('2026-11-30T12:05:00.000Z', 0, 2000),
      ...noise,
      at('2026-11-30T12:06:00.000Z', 0, 3000),
    ]);
    expect(measureSessionContextAtOrAfter(p, SINCE, { chunkBytes: 13 })).toMatchObject({ status: 'measured', tokens: 2000 });
  });
});

// B-1534: scanSessionSince / countConductInjections.

describe('scanSessionSince (B-1534)', () => {
  const inj = (extra: Record<string, unknown> = {}) => ({
    type: 'user',
    isMeta: true,
    message: {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'Base directory for this skill: /p/skills/harmony-conduct\n\n# Conduct\n...\n\nARGUMENTS: B-9999 --one-shot',
        },
      ],
    },
    ...extra,
  });
  const compact = { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 1 } };
  const toolOutput = {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          content:
            'Base directory for this skill: /p/skills/harmony-conduct\n{"type":"system","subtype":"compact_boundary"}',
        },
      ],
    },
  };

  it('finds an injection after the offset, with its arguments', () => {
    const p = file([{ type: 'user', message: { content: 'hi' } }, inj()]);
    const r = scanSessionSince(p, 0);
    expect(r).toEqual({ status: 'ok', injections: 1, compactedAfterInjection: false, lastInjectionArgs: 'B-9999 --one-shot' });
  });

  it('accepts a string content injection', () => {
    const p = file([{ type: 'user', isMeta: true, message: { content: 'Base directory for this skill: /x/skills/harmony-conduct\nbody' } }]);
    expect(scanSessionSince(p, 0)).toMatchObject({ status: 'ok', injections: 1 });
  });

  it('does not count an injection before the offset', () => {
    const p = file([inj()]);
    const offset = statSync(p).size;
    appendFileSync(p, JSON.stringify(turn(1, 2, 3)) + '\n');
    expect(scanSessionSince(p, offset)).toMatchObject({ status: 'ok', injections: 0, compactedAfterInjection: false });
  });

  it('reports a compaction after the injection', () => {
    const p = file([inj(), turn(1, 2, 3), compact]);
    expect(scanSessionSince(p, 0)).toMatchObject({ status: 'ok', injections: 1, compactedAfterInjection: true });
  });

  it('a compaction before the injection is not compacted-after', () => {
    const p = file([compact, inj()]);
    expect(scanSessionSince(p, 0)).toMatchObject({ status: 'ok', injections: 1, compactedAfterInjection: false });
  });

  it('ignores a sidechain injection', () => {
    const p = file([inj({ isSidechain: true })]);
    expect(scanSessionSince(p, 0)).toMatchObject({ status: 'ok', injections: 0 });
  });

  it('ignores another skill injection', () => {
    const p = file([{ type: 'user', isMeta: true, message: { content: 'Base directory for this skill: /p/skills/start-work\nx' } }]);
    expect(scanSessionSince(p, 0)).toMatchObject({ status: 'ok', injections: 0 });
  });

  it('does not count tool-output text naming compact_boundary and the injection prefix', () => {
    const p = file([inj(), toolOutput]);
    expect(scanSessionSince(p, 0)).toMatchObject({ status: 'ok', injections: 1, compactedAfterInjection: false });
    const q = file([toolOutput]);
    expect(countConductInjections(q)).toMatchObject({ status: 'ok', injections: 0, compactedAfterInjection: false });
  });

  it('reads across small chunks', () => {
    const p = file([turn(1, 2, 3), inj(), compact]);
    expect(scanSessionSince(p, 0, { chunkBytes: 7 })).toMatchObject({ injections: 1, compactedAfterInjection: true });
  });

  it('a missing file is unreadable', () => {
    expect(scanSessionSince('/nonexistent/b1534.jsonl', 0)).toEqual({ status: 'unreadable', reason: 'missing-file' });
  });

  it('a bounded read stops at maxScanBytes (scan-bound); an unbounded read counts the whole file', () => {
    const pad = Array.from({ length: 40 }, () => ({ type: 'assistant', message: { content: 'y'.repeat(200) } }));
    const p = file([...pad, inj(), compact]);
    const opts = { maxScanBytes: 2048, chunkBytes: 256 };
    expect(statSync(p).size).toBeGreaterThan(4 * opts.maxScanBytes);
    expect(scanSessionSince(p, 0, opts)).toEqual({ status: 'unreadable', reason: 'scan-bound' });
    expect(countConductInjections(p, opts)).toEqual({ status: 'unreadable', reason: 'scan-bound' });
    const whole = { maxScanBytes: UNBOUNDED_SCAN, chunkBytes: 256 };
    expect(scanSessionSince(p, 0, whole)).toMatchObject({ status: 'ok', injections: 1, compactedAfterInjection: true });
    expect(countConductInjections(p, whole)).toMatchObject({ status: 'ok', injections: 1, compactedAfterInjection: true });
  });

  it('an offset past the end of the file is unreadable', () => {
    const p = file([inj()]);
    expect(scanSessionSince(p, statSync(p).size + 10)).toEqual({ status: 'unreadable', reason: 'offset-past-end' });
  });
});
