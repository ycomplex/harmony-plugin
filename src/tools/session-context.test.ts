// B-1527: measureSessionContext reads a Claude Code session JSONL from the end and reports the last
// main-conversation turn's context in tokens, a compaction, or why it could not measure.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, truncateSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureSessionContext } from './session-context.js';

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
