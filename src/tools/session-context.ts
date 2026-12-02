// B-1527 / B-1528: measure a Claude Code session's context, in TOKENS, from its JSONL transcript.
// This is the ONE session-context reader; it offers two reads over the same per-line rules.
//
//   - `measureSessionContext` (exit read, B-1527): the LAST qualifying main-conversation turn, read
//     FROM THE END. Used by `harmony session resume-guard` (src/cli/commands/session.ts) before either
//     resume path (provision.sh's same-conduction discovery, entrypoint.sh's cross-conduction one)
//     passes --resume: a session whose last main turn carried more context than the run's ceiling
//     starts fresh instead.
//   - `measureSessionContextAtOrAfter` (entry read, B-1528): the FIRST qualifying main-conversation
//     turn whose `timestamp` is at or after a given instant, read FORWARD. A compact_boundary is
//     ignored here: entry is the first real turn.
//
// B-1528 (`harmony leg-cost record`) stores both beside each invocation's cost: exit = the exit
// read's tokens ONLY when it is `measured` (`compacted` / `unmeasured` → null), and entry = the entry
// read's tokens from the invocation's start, only for a resumed invocation (else null). Never 0.
//
// The exit read goes FROM THE END, in chunks, because a long session file can be very large (around
// 100K lines); it stops at the first qualifying record. Both reads are bounded by bytes (default
// 64 MiB), past which the result is `unmeasured` ('scan-bound').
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

type LineVerdict = SessionContextResult | null;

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
function classifyLine(line: string): LineVerdict {
  const r = parseRecord(line, true);
  if (!r) return null;
  return compactVerdict(r) ?? turnVerdict(r);
}

/** Entry-read classifier: a qualifying turn whose timestamp is at or after `sinceMs`. A record with
 *  a missing or unparseable timestamp is skipped; a compaction is ignored. */
function classifyEntryLine(line: string, sinceMs: number): LineVerdict {
  const r = parseRecord(line, false);
  if (!r) return null;
  const v = turnVerdict(r);
  if (!v || v.timestamp === undefined) return null;
  const at = Date.parse(v.timestamp);
  if (!Number.isFinite(at) || at < sinceMs) return null;
  return v;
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

/** B-1528 entry read: the FIRST qualifying main-conversation turn whose `timestamp` is at or after
 *  `sinceIso`, read forward from the start of the file and bounded by `maxScanBytes` (past the bound
 *  with nothing found → `unmeasured` 'scan-bound'). Same qualifying rules as the exit read; a
 *  compact_boundary is ignored. Never `compacted`. NEVER throws. */
export function measureSessionContextAtOrAfter(
  path: string,
  sinceIso: string,
  opts: MeasureSessionContextOptions = {},
): SessionContextResult {
  const sinceMs = typeof sinceIso === 'string' ? Date.parse(sinceIso) : NaN;
  if (!Number.isFinite(sinceMs)) return { status: 'unmeasured', reason: 'invalid-since' };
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

    const check = (bytes: Buffer): LineVerdict => {
      const line = bytes.toString('utf8').trim();
      return line ? classifyEntryLine(line, sinceMs) : null;
    };
    let pos = 0;
    let carry: Buffer = Buffer.alloc(0); // an incomplete line carried into the next chunk
    while (pos < size) {
      if (pos >= maxScan) return { status: 'unmeasured', reason: 'scan-bound' };
      const len = Math.min(chunkSize, size - pos, maxScan - pos);
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, len, pos);
      if (n <= 0) break;
      pos += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let start = 0;
      for (let nl = data.indexOf(0x0a, start); nl >= 0; nl = data.indexOf(0x0a, start)) {
        const v = check(data.subarray(start, nl));
        if (v) return v;
        start = nl + 1;
      }
      carry = Buffer.from(data.subarray(start));
    }
    if (carry.length) {
      const v = check(carry);
      if (v) return v;
    }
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

// ---------------------------------------------------------------------------------------------------
// B-1534: the conduct-injection scan. A worker leg that RESUMES a session sends a short continuation
// prompt instead of the whole harmony-conduct skill only when the session already holds a current,
// uncompacted copy of it. `scanSessionSince` reads records at byte >= offset, forward, with the same
// per-line JSON parsing as the reads above (never a text grep: raw text carries "compact_boundary"
// inside tool output).
//
// Record shapes:
//   - conduct injection: {type:'user', isMeta:true, message:{content: string | [{type:'text', text}]}}
//     whose text starts with 'Base directory for this skill: ' and whose first line ends with
//     '/skills/harmony-conduct'. A sidechain record (isSidechain:true) is ignored.
//   - compaction: {type:'system', subtype:'compact_boundary'}.
// NEVER throws.

export type SessionScanResult =
  | { status: 'ok'; injections: number; compactedAfterInjection: boolean; lastInjectionArgs?: string }
  | { status: 'unreadable'; reason: string };

const INJECTION_PREFIX = 'Base directory for this skill: ';
const CONDUCT_SKILL_SUFFIX = '/skills/harmony-conduct';

function injectionText(r: Record<string, unknown>): string | null {
  if (r.type !== 'user' || r.isMeta !== true || r.isSidechain === true) return null;
  const msg = r.message;
  if (!msg || typeof msg !== 'object') return null;
  const content = (msg as Record<string, unknown>).content;
  let text: string | undefined;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text') {
        const t = (part as Record<string, unknown>).text;
        if (typeof t === 'string') {
          text = t;
          break;
        }
      }
    }
  }
  if (typeof text !== 'string' || !text.startsWith(INJECTION_PREFIX)) return null;
  const firstLine = text.split('\n', 1)[0].trimEnd();
  return firstLine.endsWith(CONDUCT_SKILL_SUFFIX) ? text : null;
}

/** The ARGUMENTS line of an injected skill body, when Claude Code appended one. */
function injectionArgs(text: string): string | undefined {
  const m = /^ARGUMENTS: (.*)$/m.exec(text);
  return m ? m[1].trim() : undefined;
}

export function scanSessionSince(
  path: string,
  offset: number,
  opts: MeasureSessionContextOptions = {},
): SessionScanResult {
  const start0 = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const maxScan = opts.maxScanBytes ?? DEFAULT_SESSION_SCAN_BYTES;
  const chunkSize = Math.max(1, opts.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(path, 'r');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return { status: 'unreadable', reason: code === 'ENOENT' ? 'missing-file' : `unreadable (${code ?? 'error'})` };
    }
    const size = fstatSync(fd).size;
    if (size === 0) return { status: 'unreadable', reason: 'empty-file' };
    if (start0 > size) return { status: 'unreadable', reason: 'offset-past-end' };

    let injections = 0;
    let compactedAfterInjection = false;
    let lastInjectionArgs: string | undefined;
    const handle = (bytes: Buffer): void => {
      const line = bytes.toString('utf8').trim();
      if (!line) return;
      if (!line.includes('compact_boundary') && !line.includes(INJECTION_PREFIX)) return; // cheap pre-filter
      let rec: unknown;
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if (!rec || typeof rec !== 'object') return;
      const r = rec as Record<string, unknown>;
      if (r.type === 'system' && r.subtype === 'compact_boundary') {
        if (injections > 0) compactedAfterInjection = true;
        return;
      }
      const text = injectionText(r);
      if (text !== null) {
        injections += 1;
        lastInjectionArgs = injectionArgs(text) ?? lastInjectionArgs;
      }
    };

    let pos = start0;
    let carry: Buffer = Buffer.alloc(0);
    while (pos < size) {
      if (pos - start0 >= maxScan) return { status: 'unreadable', reason: 'scan-bound' };
      const len = Math.min(chunkSize, size - pos, maxScan - (pos - start0));
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, len, pos);
      if (n <= 0) break;
      pos += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let start = 0;
      for (let nl = data.indexOf(0x0a, start); nl >= 0; nl = data.indexOf(0x0a, start)) {
        handle(data.subarray(start, nl));
        start = nl + 1;
      }
      carry = Buffer.from(data.subarray(start));
    }
    if (carry.length) handle(carry);
    const out: SessionScanResult = { status: 'ok', injections, compactedAfterInjection };
    if (lastInjectionArgs !== undefined) out.lastInjectionArgs = lastInjectionArgs;
    return out;
  } catch (err) {
    return { status: 'unreadable', reason: `error (${(err as Error)?.message ?? 'unknown'})` };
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

/** B-1534: the conduct injections in a whole session file (offset 0). NEVER throws. */
export function countConductInjections(path: string, opts: MeasureSessionContextOptions = {}): SessionScanResult {
  return scanSessionSince(path, 0, opts);
}
