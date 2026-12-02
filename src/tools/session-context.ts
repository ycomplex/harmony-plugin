// B-1527: measure a prior Claude Code session's context, in TOKENS, from its JSONL transcript.
//
// Used by `harmony session resume-guard` (src/cli/commands/session.ts) before either resume path
// (provision.sh's same-conduction discovery, entrypoint.sh's cross-conduction one) passes --resume:
// a session whose last main-conversation turn carried more context than the run's ceiling starts
// fresh instead. Reusable (B-1528 reads the same measurement).
//
// The file is read FROM THE END, in chunks, because a long session file can be very large (around
// 100K lines). The scan stops at the first qualifying record, or at a byte bound (default 64 MiB),
// past which the result is `unmeasured` ('scan-bound').
//
// Record shapes (checked on a Claude Code 2.1.333 session file):
//   - main turn: {type:'assistant', isSidechain:false|absent, timestamp, message:{model, usage:{
//       input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens}}}
//     context = input + cache_read + cache_creation.
//   - synthetic turn: message.model '<synthetic>' with zero usage — skipped.
//   - compaction: {type:'system', subtype:'compact_boundary', compactMetadata:{preTokens, postTokens}}
//     — met before (scanning backward) any qualifying turn → `compacted`.
//   - every other type (attachment, api-request, user, queue-operation, ...) is ignored.
//
// NEVER throws: every failure is an `unmeasured` result with a reason.

import { openSync, readSync, fstatSync, closeSync } from 'node:fs';

export type SessionContextResult =
  | { status: 'measured'; tokens: number; timestamp?: string }
  | { status: 'compacted'; preTokens?: number; postTokens?: number }
  | { status: 'unmeasured'; reason: string };

export interface MeasureSessionContextOptions {
  /** Maximum bytes to scan backward from the end of the file. Default 64 MiB. */
  maxScanBytes?: number;
  /** Read chunk size. Default 1 MiB. */
  chunkBytes?: number;
}

export const DEFAULT_SESSION_SCAN_BYTES = 64 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 1024 * 1024;

type LineVerdict = SessionContextResult | null;

function finiteNonNeg(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Classify one line. `null` = not a qualifying record, keep scanning. */
function classifyLine(line: string): LineVerdict {
  // Cheap pre-filter: only assistant and system records can matter, and they outnumber nothing.
  if (!line.includes('"assistant"') && !line.includes('compact_boundary')) return null;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }
  if (!rec || typeof rec !== 'object') return null;
  const r = rec as Record<string, unknown>;
  if (r.type === 'system' && r.subtype === 'compact_boundary') {
    const meta = (r.compactMetadata && typeof r.compactMetadata === 'object'
      ? r.compactMetadata
      : {}) as Record<string, unknown>;
    const out: SessionContextResult = { status: 'compacted' };
    const pre = finiteNonNeg(meta.preTokens);
    const post = finiteNonNeg(meta.postTokens);
    if (pre !== undefined) out.preTokens = pre;
    if (post !== undefined) out.postTokens = post;
    return out;
  }
  if (r.type !== 'assistant') return null;
  if (r.isSidechain === true) return null;
  const msg = r.message;
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m.model === '<synthetic>') return null;
  const usage = m.usage;
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const input = finiteNonNeg(u.input_tokens);
  const cacheRead = finiteNonNeg(u.cache_read_input_tokens);
  const cacheCreate = finiteNonNeg(u.cache_creation_input_tokens);
  if (input === undefined && cacheRead === undefined && cacheCreate === undefined) return null;
  const tokens = (input ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0);
  if (tokens <= 0) return null; // a zero read is never reported as measured
  const out: SessionContextResult = { status: 'measured', tokens };
  if (typeof r.timestamp === 'string') out.timestamp = r.timestamp;
  return out;
}

export function measureSessionContext(
  path: string,
  opts: MeasureSessionContextOptions = {},
): SessionContextResult {
  const maxScan = opts.maxScanBytes ?? DEFAULT_SESSION_SCAN_BYTES;
  const chunkSize = Math.max(1, opts.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(path, 'r');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return { status: 'unmeasured', reason: code === 'ENOENT' ? 'missing-file' : `unreadable (${code ?? 'error'})` };
    }
    const size = fstatSync(fd).size;
    if (size === 0) return { status: 'unmeasured', reason: 'empty-file' };

    // Scan chunks backward for newlines, tracking line boundaries as FILE offsets; each complete
    // line is read once by range, so a long line never forces re-copying buffered data.
    const readLine = (from: number, to: number): SessionContextResult | null => {
      if (to <= from) return null;
      const buf = Buffer.alloc(to - from);
      readSync(fd as number, buf, 0, buf.length, from);
      const line = buf.toString('utf8').trim();
      return line ? classifyLine(line) : null;
    };
    let pos = size;
    let scanned = 0;
    let lineEnd = size; // exclusive file offset of the line currently being delimited
    while (pos > 0) {
      if (scanned >= maxScan) return { status: 'unmeasured', reason: 'scan-bound' };
      const len = Math.min(chunkSize, pos, maxScan - scanned);
      pos -= len;
      scanned += len;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, pos);
      for (let i = buf.lastIndexOf(0x0a); i >= 0; i = i > 0 ? buf.lastIndexOf(0x0a, i - 1) : -1) {
        const nl = pos + i;
        const v = readLine(nl + 1, lineEnd);
        if (v) return v;
        lineEnd = nl;
      }
    }
    const first = readLine(0, lineEnd);
    if (first) return first;
    return { status: 'unmeasured', reason: 'no-qualifying-record' };
  } catch (err) {
    return { status: 'unmeasured', reason: `error (${(err as Error)?.message ?? 'unknown'})` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
