// B-1534: the prompt chooser and the injection marker.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, appendFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  choosePrompt,
  continuationPrompt,
  markerPath,
  parseConductArgs,
  recordInjection,
  type InjectionFs,
} from './session-injection.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const PROMPT = '/harmony-plugin:harmony-conduct B-9999 --one-shot';
const NO_SKILL = 'Do not invoke the harmony-conduct skill again through the Skill tool: its instructions are already loaded.';

function plugin(version = '1.2.3', skill = '# conduct\n'): string {
  const d = mkdtempSync(join(tmpdir(), 'b1534-plugin-'));
  dirs.push(d);
  mkdirSync(join(d, '.claude-plugin'));
  mkdirSync(join(d, 'skills', 'harmony-conduct'), { recursive: true });
  writeFileSync(join(d, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'harmony-plugin', version }));
  writeFileSync(join(d, 'skills', 'harmony-conduct', 'SKILL.md'), skill);
  return d;
}

const injection = {
  type: 'user',
  isMeta: true,
  message: { content: [{ type: 'text', text: 'Base directory for this skill: /p/skills/harmony-conduct\n\nbody' }] },
};
const compact = { type: 'system', subtype: 'compact_boundary' };

function transcript(lines: object[]): string {
  const d = mkdtempSync(join(tmpdir(), 'b1534-proj-'));
  dirs.push(d);
  const p = join(d, '11111111-2222-3333-4444-555555555555.jsonl');
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
  return p;
}

/** A recorded full injection: marker at offset 0, then the injection record. */
function injected(pluginDir: string, prompt = PROMPT, after: object[] = []): string {
  const s = transcript([]);
  expect(recordInjection({ prompt, pluginDir, sessionFile: s, transcriptOffset: 0 })).toEqual({ ok: true });
  appendFileSync(s, [injection, ...after].map((l) => JSON.stringify(l)).join('\n') + '\n');
  return s;
}

describe('parseConductArgs', () => {
  it('returns the verbatim argument string', () => {
    expect(parseConductArgs(PROMPT)).toBe('B-9999 --one-shot');
    expect(parseConductArgs('/harmony-plugin:harmony-conduct  B-1 --one-shot --x=y \n')).toBe('B-1 --one-shot --x=y');
  });
  it('null for anything else', () => {
    expect(parseConductArgs('hello')).toBeNull();
    expect(parseConductArgs('/harmony-plugin:harmony-conduct')).toBeNull();
    expect(parseConductArgs('/harmony-plugin:harmony-conduct   ')).toBeNull();
  });
});

describe('continuationPrompt', () => {
  it('is the exact text', () => {
    expect(continuationPrompt('B-9999 --one-shot', '0.17.70')).toBe(
      'Continue /harmony-plugin:harmony-conduct with ARGUMENTS: B-9999 --one-shot. This is a new leg of that run. ' +
        'The harmony-conduct instructions already in this session (plugin 0.17.70, loaded with these exact arguments, ' +
        'not compacted since) apply in full and unchanged. Do not invoke the harmony-conduct skill again through the ' +
        "Skill tool: its instructions are already loaded. Start again at the skill's §0 and §1: write this leg's " +
        'conduct breadcrumb, parse ARGUMENTS as §1a requires, call get_project and get_task fresh, and treat every ' +
        'ticket state, brief or pause you remember from earlier in this session as stale until re-read.',
    );
  });
});

describe('choosePrompt (B-1534)', () => {
  it('continuation when the resumed session holds the current, uncompacted injection', () => {
    const p = plugin();
    const s = injected(p);
    const c = choosePrompt({ prompt: PROMPT, pluginDir: p, sessionFile: s, invocation: 'resume' });
    expect(c.prompt_kind).toBe('continuation');
    expect(c.reason).toBe('resumed-session-holds-current-instructions');
    expect(c.prompt).toBe(continuationPrompt('B-9999 --one-shot', '1.2.3'));
    expect(c.prompt).toContain(NO_SKILL);
  });

  it('carries verbatim args including --one-shot and an extra flag', () => {
    const p = plugin();
    const prompt = '/harmony-plugin:harmony-conduct B-9999 --one-shot --model=opus';
    const s = injected(p, prompt);
    const c = choosePrompt({ prompt, pluginDir: p, sessionFile: s, invocation: 'cross-resume' });
    expect(c.prompt_kind).toBe('continuation');
    expect(c.prompt).toContain('ARGUMENTS: B-9999 --one-shot --model=opus.');
  });

  const fullCases: Array<[string, () => Parameters<typeof choosePrompt>[0]]> = [
    ['new-session', () => ({ prompt: PROMPT, pluginDir: plugin(), invocation: 'cold' })],
    ['cold-fallback', () => ({ prompt: PROMPT, pluginDir: plugin(), invocation: 'cold-fallback' })],
    ['not-a-conduct-prompt', () => ({ prompt: 'do things', pluginDir: plugin(), sessionFile: transcript([]), invocation: 'resume' })],
    ['no-marker', () => ({ prompt: PROMPT, pluginDir: plugin(), invocation: 'resume' })],
    ['no-marker', () => ({ prompt: PROMPT, pluginDir: plugin(), sessionFile: transcript([injection]), invocation: 'resume' })],
    [
      'marker-unreadable',
      () => {
        const s = transcript([injection]);
        writeFileSync(markerPath(s), '{not json');
        return { prompt: PROMPT, pluginDir: plugin(), sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'marker-unreadable',
      () => {
        const s = transcript([injection]);
        writeFileSync(markerPath(s), JSON.stringify({ v: 2 }));
        return { prompt: PROMPT, pluginDir: plugin(), sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'plugin-version-changed',
      () => {
        const s = injected(plugin('1.0.0'));
        const p2 = plugin('1.0.1');
        const m = JSON.parse(readFileSync(markerPath(s), 'utf8'));
        writeFileSync(markerPath(s), JSON.stringify({ ...m, plugin_dir: p2 }));
        return { prompt: PROMPT, pluginDir: p2, sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'skill-text-changed',
      () => {
        const p = plugin();
        const s = injected(p);
        writeFileSync(join(p, 'skills', 'harmony-conduct', 'SKILL.md'), '# conduct v2\n');
        return { prompt: PROMPT, pluginDir: p, sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'plugin-dir-changed',
      () => {
        const s = injected(plugin());
        return { prompt: PROMPT, pluginDir: plugin(), sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'arguments-changed',
      () => {
        const p = plugin();
        const s = injected(p);
        return { prompt: '/harmony-plugin:harmony-conduct B-9999', pluginDir: p, sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'transcript-unreadable',
      () => {
        const p = plugin();
        const s = injected(p);
        rmSync(s);
        return { prompt: PROMPT, pluginDir: p, sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'injection-not-found',
      () => {
        const p = plugin();
        const s = transcript([injection]);
        recordInjection({ prompt: PROMPT, pluginDir: p, sessionFile: s, transcriptOffset: statSync(s).size });
        appendFileSync(s, JSON.stringify({ type: 'user', message: { content: 'x' } }) + '\n');
        return { prompt: PROMPT, pluginDir: p, sessionFile: s, invocation: 'resume' };
      },
    ],
    [
      'compacted-since-injection',
      () => {
        const p = plugin();
        return { prompt: PROMPT, pluginDir: p, sessionFile: injected(p, PROMPT, [compact]), invocation: 'resume' };
      },
    ],
  ];

  it.each(fullCases)('full, reason %s, with the original prompt unchanged', (reason, mk) => {
    const input = mk();
    const c = choosePrompt(input);
    expect(c).toEqual({ prompt_kind: 'full', reason, prompt: input.prompt });
  });

  it('chooser-failed when the plugin dir cannot be read mid-way (a directory where a file is expected)', () => {
    const p = plugin();
    const s = injected(p);
    rmSync(join(p, 'skills', 'harmony-conduct', 'SKILL.md'));
    mkdirSync(join(p, 'skills', 'harmony-conduct', 'SKILL.md'));
    expect(choosePrompt({ prompt: PROMPT, pluginDir: p, sessionFile: s, invocation: 'resume' })).toEqual({
      prompt_kind: 'full',
      reason: 'chooser-failed',
      prompt: PROMPT,
    });
  });

  it('chooser-failed when an injected fs throws', () => {
    const p = plugin();
    const s = injected(p);
    let calls = 0;
    const fs: InjectionFs = {
      readFileSync: (path) => {
        calls += 1;
        if (calls > 1) throw new Error('boom');
        return readFileSync(path);
      },
      writeFileSync: () => {},
      renameSync: () => {},
    };
    expect(choosePrompt({ prompt: PROMPT, pluginDir: p, sessionFile: s, invocation: 'resume' }, fs).reason).toBe(
      'chooser-failed',
    );
  });
});

describe('recordInjection (B-1534)', () => {
  it('writes the marker atomically beside the transcript', () => {
    const p = plugin('9.9.9', 'abc');
    const s = transcript([]);
    const r = recordInjection(
      { prompt: PROMPT, pluginDir: p, sessionFile: s, transcriptOffset: 42 },
      undefined,
      () => new Date('2026-12-01T00:00:00.000Z'),
    );
    expect(r).toEqual({ ok: true });
    expect(markerPath(s)).toBe(s.replace(/\.jsonl$/, '.harmony-injection.json'));
    expect(JSON.parse(readFileSync(markerPath(s), 'utf8'))).toEqual({
      v: 1,
      plugin_version: '9.9.9',
      skill_sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      plugin_dir: p,
      args: 'B-9999 --one-shot',
      injected_at: '2026-12-01T00:00:00.000Z',
      transcript_offset: 42,
    });
  });

  it('returns ok:false, never throws, when the write fails', () => {
    const p = plugin();
    const r = recordInjection({ prompt: PROMPT, pluginDir: p, sessionFile: '/nonexistent-dir/b1534/s.jsonl', transcriptOffset: 0 });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(existsSync('/nonexistent-dir/b1534')).toBe(false);
  });

  it('returns ok:false for a non-conduct prompt', () => {
    expect(recordInjection({ prompt: 'x', pluginDir: plugin(), sessionFile: transcript([]), transcriptOffset: 0 }).ok).toBe(false);
  });
});
