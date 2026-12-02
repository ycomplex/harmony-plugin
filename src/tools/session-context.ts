// B-1527 / B-1528: measure a Claude Code session's context, in TOKENS, from its JSONL transcript.
// This is the ONE session-context reader; it offers two reads over the same per-line rules.
//
//   - `measureSessionContext` (exit read, B-1527): the LAST qualifying main-conversation turn, read
//     FROM THE END. Used by `harmony session resume-guard` (src/cli/commands/session.ts) before either
//     resume path (provision.sh's same-conduction discovery, entrypoint.sh's cross-conduction one)
//     passes --resume: a session whose last main turn carried more context than the run's ceiling
//     starts fresh instead.
//   - `measureSessionContextAtOrAfter` (entry read, B-1528): the FIRST qualifying main-conversation
//     turn whose `timestamp` is at or after a given instant, also read FROM THE END: a resumed
//     invocation's turns are the file's last ones, so the read walks back until the first qualifying
//     turn before that instant and returns the earliest at-or-after turn it passed. A compact_boundary
//     is ignored here: entry is the first real turn.
//
// B-1528 (`harmony leg-cost record`) stores both beside each invocation's cost: exit = the exit
// read's tokens ONLY when it is `measured` (`compacted` / `unmeasured` → null), and entry = the entry
// read's tokens from the invocation's start, only for a resumed invocation (else null). Never 0.
//
// Both reads go FROM THE END, in chunks, because a long session file can be very large (around
// 100K lines, beyond 190 MB); the exit read stops at the first qualifying record, the entry read at
// the first qualifying turn before its instant. Both are bounded by the bytes read back from the end
// (default 64 MiB): a read that reaches the bound before its stop is `unmeasured` ('scan-bound').
//
// Record shapes (checked on a Claude Code 2.1.333 session file):
//   - main turn: {type:'assistant', isSidechain:false|absent, timestamp, message:{model, usage:{
//       input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens}}}
//     context = input + cache_read + cache_creation.
//   - synthetic turn: message.model '<synthetic>' with zero usage — skipped.
//   - compaction: {type:'system', subtype:'compact_boundary', compactMetadata:{preTokens, postTokens}}
//     — met before (scanning backward) any qualifying turn → `compacted` (exit read only).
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

function finiteNonNeg(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Parse one line into a record object, or null. `wantCompact` widens the cheap pre-filter. */
function parseRecord(line: string, wantCompact: boolean): Record<string, unknown> | null {
  // Cheap pre-filter: only assistant (and, for the exit read, system) records can matter.
  if (!line.includes('"assistant"') && !(wantCompact && line.includes('compact_boundary'))) return null;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }
  if (!rec || typeof rec !== 'object') return null;
  return rec as Record<string, unknown>;
}

/** The compaction verdict of a compact_boundary record, else null. */
function compactVerdict(r: Record<string, unknown>): SessionContextResult | null {
  if (r.type !== 'system' || r.subtype !== 'compact_boundary') return null;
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

/** The measured verdict of a QUALIFYING main-conversation turn, else null. The one set of
 *  qualifying rules both reads share: an assistant record, not a sidechain, not `<synthetic>`, with
 *  usage, and a non-zero context (a zero read is never reported as measured). */
function turnVerdict(r: Record<string, unknown>): Extract<SessionContextResult, { status: 'measured' }> | null {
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
  const out: Extract<SessionContextResult, { status: 'measured' }> = { status: 'measured', tokens };
  if (typeof r.timestamp === 'string') out.timestamp = r.timestamp;
  return out;
}

/** Exit-read classifier: a qualifying turn or a compaction. `null` = keep scanning. */
function classifyLine(line: string): SessionContextResult | null {
  const r = parseRecord(line, true);
  if (!r) return null;
  return compactVerdict(r) ?? turnVerdict(r);
}

/** How a backward scan ended: a visitor stopped it, it reached the start of the file, or it reached
 *  the byte bound first (the lines it never reached are unknown). */
type ScanEnd = 'stopped' | 'start-of-file' | 'scan-bound';

/** Open `path` and hand its descriptor and size to `body`; the missing / unreadable / empty / thrown
 *  cases become `unmeasured`, and the descriptor is always closed. Shared by both reads. */
function withSessionFile(
  path: string,
  body: (fd: number, size: number) => SessionContextResult,
): SessionContextResult {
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
    return body(fd, size);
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

/** Walk the file's non-blank lines from the LAST to the first, in chunks, calling `visit` on each
 *  trimmed line until it returns true ('stopped'). At most `maxScan` bytes are read from the end; a
 *  line not wholly inside them is never visited ('scan-bound'). Shared by both reads. */
function scanLinesBackward(
  fd: number,
  size: number,
  opts: MeasureSessionContextOptions,
  visit: (line: string) => boolean,
): ScanEnd {
  const maxScan = opts.maxScanBytes ?? DEFAULT_SESSION_SCAN_BYTES;
  const chunkSize = Math.max(1, opts.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  // Scan chunks backward for newlines, tracking line boundaries as FILE offsets; each complete
  // line is read once by range, so a long line never forces re-copying buffered data.
  const readLine = (from: number, to: number): boolean => {
    if (to <= from) return false;
    const buf = Buffer.alloc(to - from);
    readSync(fd, buf, 0, buf.length, from);
    const line = buf.toString('utf8').trim();
    return line ? visit(line) : false;
  };
  let pos = size;
  let scanned = 0;
  let lineEnd = size; // exclusive file offset of the line currently being delimited
  while (pos > 0) {
    if (scanned >= maxScan) return 'scan-bound';
    const len = Math.min(chunkSize, pos, maxScan - scanned);
    pos -= len;
    scanned += len;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, pos);
    for (let i = buf.lastIndexOf(0x0a); i >= 0; i = i > 0 ? buf.lastIndexOf(0x0a, i - 1) : -1) {
      const nl = pos + i;
      if (readLine(nl + 1, lineEnd)) return 'stopped';
      lineEnd = nl;
    }
  }
  return readLine(0, lineEnd) ? 'stopped' : 'start-of-file';
}

export function measureSessionContext(
  path: string,
  opts: MeasureSessionContextOptions = {},
): SessionContextResult {
  return withSessionFile(path, (fd, size) => {
    let found: SessionContextResult | null = null;
    const end = scanLinesBackward(fd, size, opts, (line) => {
      found = classifyLine(line);
      return found !== null;
    });
    if (end === 'scan-bound') return { status: 'unmeasured', reason: 'scan-bound' };
    return found ?? { status: 'unmeasured', reason: 'no-qualifying-record' };
  });
}

/** B-1528 entry read: the FIRST qualifying main-conversation turn whose `timestamp` is at or after
 *  `sinceIso`. A resumed invocation's turns sit at the END of its session file, so the read goes
 *  BACKWARD from the end: it walks qualifying turns (same rules as the exit read), remembers the
 *  earliest one at or after `since`, and stops at the first qualifying turn strictly before `since`,
 *  returning the remembered turn (none → `unmeasured` 'no-qualifying-record'; the start of the file
 *  is treated the same way). `maxScanBytes` bounds how far back from the end it reads: reaching the
 *  bound before a before-`since` turn → `unmeasured` 'scan-bound', never the earliest turn seen so
 *  far, since an earlier at-or-after turn may lie beyond the bound. A record with a missing or
 *  unparseable timestamp is skipped (neither remembered nor a stop); a compact_boundary is ignored.
 *  Never `compacted`. NEVER throws. */
export function measureSessionContextAtOrAfter(
  path: string,
  sinceIso: string,
  opts: MeasureSessionContextOptions = {},
): SessionContextResult {
  const sinceMs = typeof sinceIso === 'string' ? Date.parse(sinceIso) : NaN;
  if (!Number.isFinite(sinceMs)) return { status: 'unmeasured', reason: 'invalid-since' };
  return withSessionFile(path, (fd, size) => {
    let earliest: SessionContextResult | null = null;
    const end = scanLinesBackward(fd, size, opts, (line) => {
      const r = parseRecord(line, false);
      if (!r) return false;
      const v = turnVerdict(r);
      if (!v || v.timestamp === undefined) return false;
      const at = Date.parse(v.timestamp);
      if (!Number.isFinite(at)) return false;
      if (at < sinceMs) return true; // the turn before the invocation: stop
      earliest = v;
      return false;
    });
    if (end === 'scan-bound') return { status: 'unmeasured', reason: 'scan-bound' };
    return earliest ?? { status: 'unmeasured', reason: 'no-qualifying-record' };
  });
}
