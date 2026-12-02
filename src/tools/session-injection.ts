// B-1534: choose the prompt a worker invocation sends, and record what a full prompt injected.
//
// Every worker invocation used to pass `/harmony-plugin:harmony-conduct <args>` as its prompt, so a
// resumed session received another full copy of the conduct skill per resumed launch. Now a launch
// that RESUMES a session which already holds a current, uncompacted copy of the skill for the same
// arguments sends a short continuation prompt instead; every other launch sends the full prompt
// unchanged. Any doubt or error means the full prompt (the behaviour before B-1534).
//
// The marker `<session-id>.harmony-injection.json`, beside the transcript, records the full prompt's
// injection: { v:1, plugin_version, skill_sha256, plugin_dir, args, injected_at, transcript_offset }.
// `choosePrompt` compares it with the plugin now loaded and scans the transcript from the recorded
// offset (src/tools/session-context.ts `scanSessionSince`) for the injection and any later compaction.
//
// Neither export throws.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { scanSessionSince } from './session-context.js';

export type Invocation = 'resume' | 'cross-resume' | 'cold' | 'cold-fallback';

export interface PromptChoice {
  prompt_kind: 'full' | 'continuation';
  reason: string;
  prompt: string;
}

export interface InjectionMarker {
  v: 1;
  plugin_version: string;
  skill_sha256: string;
  plugin_dir: string;
  args: string;
  injected_at: string;
  transcript_offset: number;
}

/** Injectable fs for tests. */
export interface InjectionFs {
  readFileSync: (path: string) => Buffer;
  writeFileSync: (path: string, data: string) => void;
  renameSync: (from: string, to: string) => void;
}

const realFs: InjectionFs = {
  readFileSync: (p) => readFileSync(p),
  writeFileSync: (p, d) => writeFileSync(p, d),
  renameSync: (a, b) => renameSync(a, b),
};

const CONDUCT_PROMPT_RE = /^\/harmony-plugin:harmony-conduct\s+(\S.*)$/s;

/** The verbatim argument string after `/harmony-plugin:harmony-conduct `, trimmed; null when the
 *  prompt is not a conduct prompt. */
export function parseConductArgs(prompt: string): string | null {
  if (typeof prompt !== 'string') return null;
  const m = CONDUCT_PROMPT_RE.exec(prompt.trim());
  if (!m) return null;
  const args = m[1].trim();
  return args ? args : null;
}

export function continuationPrompt(args: string, pluginVersion: string): string {
  return (
    `Continue /harmony-plugin:harmony-conduct with ARGUMENTS: ${args}. This is a new leg of that run. ` +
    `The harmony-conduct instructions already in this session (plugin ${pluginVersion}, loaded with these exact ` +
    `arguments, not compacted since) apply in full and unchanged. Do not invoke the harmony-conduct skill again ` +
    `through the Skill tool: its instructions are already loaded. Start again at the skill's §0 and §1: write this ` +
    `leg's conduct breadcrumb, parse ARGUMENTS as §1a requires, call get_project and get_task fresh, and treat ` +
    `every ticket state, brief or pause you remember from earlier in this session as stale until re-read.`
  );
}

/** `<dir of transcript>/<session-id>.harmony-injection.json`. */
export function markerPath(sessionFile: string): string {
  const id = basename(sessionFile).replace(/\.jsonl$/, '');
  return join(dirname(sessionFile), `${id}.harmony-injection.json`);
}

function pluginVersionOf(pluginDir: string, fs: InjectionFs): string {
  const raw = JSON.parse(fs.readFileSync(join(pluginDir, '.claude-plugin', 'plugin.json')).toString('utf8')) as {
    version?: unknown;
  };
  if (typeof raw.version !== 'string' || !raw.version) throw new Error('plugin.json has no version');
  return raw.version;
}

function skillSha256(pluginDir: string, fs: InjectionFs): string {
  return createHash('sha256')
    .update(fs.readFileSync(join(pluginDir, 'skills', 'harmony-conduct', 'SKILL.md')))
    .digest('hex');
}

function readMarker(path: string, fs: InjectionFs): InjectionMarker | 'missing' | 'unreadable' {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  let m: unknown;
  try {
    m = JSON.parse(raw.toString('utf8'));
  } catch {
    return 'unreadable';
  }
  if (!m || typeof m !== 'object') return 'unreadable';
  const r = m as Record<string, unknown>;
  if (
    r.v !== 1 ||
    typeof r.plugin_version !== 'string' ||
    typeof r.skill_sha256 !== 'string' ||
    typeof r.plugin_dir !== 'string' ||
    typeof r.args !== 'string' ||
    typeof r.injected_at !== 'string' ||
    typeof r.transcript_offset !== 'number' ||
    !Number.isInteger(r.transcript_offset) ||
    r.transcript_offset < 0
  ) {
    return 'unreadable';
  }
  return r as unknown as InjectionMarker;
}

export function choosePrompt(
  input: { prompt: string; pluginDir: string; sessionFile?: string; invocation: Invocation | string },
  fs: InjectionFs = realFs,
): PromptChoice {
  const original = input?.prompt;
  const full = (reason: string): PromptChoice => ({ prompt_kind: 'full', reason, prompt: original });
  try {
    const { prompt, pluginDir, sessionFile, invocation } = input;
    if (invocation === 'cold') return full('new-session');
    if (invocation === 'cold-fallback') return full('cold-fallback');
    if (invocation !== 'resume' && invocation !== 'cross-resume') return full('unknown-invocation');
    const args = parseConductArgs(prompt);
    if (args === null) return full('not-a-conduct-prompt');
    if (!sessionFile) return full('no-marker');
    const marker = readMarker(markerPath(sessionFile), fs);
    if (marker === 'missing') return full('no-marker');
    if (marker === 'unreadable') return full('marker-unreadable');
    const version = pluginVersionOf(pluginDir, fs);
    if (marker.plugin_version !== version) return full('plugin-version-changed');
    if (marker.skill_sha256 !== skillSha256(pluginDir, fs)) return full('skill-text-changed');
    if (marker.plugin_dir !== pluginDir) return full('plugin-dir-changed');
    if (marker.args !== args) return full('arguments-changed');
    const scan = scanSessionSince(sessionFile, marker.transcript_offset);
    if (scan.status !== 'ok') return full('transcript-unreadable');
    if (scan.injections === 0) return full('injection-not-found');
    if (scan.compactedAfterInjection) return full('compacted-since-injection');
    return {
      prompt_kind: 'continuation',
      reason: 'resumed-session-holds-current-instructions',
      prompt: continuationPrompt(args, version),
    };
  } catch {
    return full('chooser-failed');
  }
}

export function recordInjection(
  input: { prompt: string; pluginDir: string; sessionFile: string; transcriptOffset: number },
  fs: InjectionFs = realFs,
  now: () => Date = () => new Date(),
): { ok: boolean; error?: string } {
  try {
    const args = parseConductArgs(input.prompt);
    if (args === null) return { ok: false, error: 'not a conduct prompt' };
    if (!input.sessionFile) return { ok: false, error: 'no session file' };
    const offset = Number(input.transcriptOffset);
    if (!Number.isInteger(offset) || offset < 0) return { ok: false, error: `invalid offset ${input.transcriptOffset}` };
    const marker: InjectionMarker = {
      v: 1,
      plugin_version: pluginVersionOf(input.pluginDir, fs),
      skill_sha256: skillSha256(input.pluginDir, fs),
      plugin_dir: input.pluginDir,
      args,
      injected_at: now().toISOString(),
      transcript_offset: offset,
    };
    const target = markerPath(input.sessionFile);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(marker) + '\n');
    fs.renameSync(tmp, target);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error)?.message ?? 'unknown' };
  }
}
