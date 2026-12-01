// B-1527: the session-resume context ceiling — default, run override, and lenient invalid values.
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RESUME_CEILING_TOKENS,
  getResumeCeiling,
  getResumeCeilingFromEnv,
  getRunConfig,
  isSessionResumeEnabled,
  RunConfigSchema,
} from './run-config.js';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');

describe('getResumeCeiling (B-1527)', () => {
  it('is the 400K default when session_resume or max_context_tokens is absent', () => {
    expect(DEFAULT_RESUME_CEILING_TOKENS).toBe(400_000);
    expect(getResumeCeiling({})).toEqual({ tokens: 400_000, source: 'default' });
    expect(getResumeCeiling({ session_resume: { enabled: true } })).toEqual({ tokens: 400_000, source: 'default' });
  });

  it('honours a positive integer override', () => {
    expect(getResumeCeiling({ session_resume: { enabled: true, max_context_tokens: 250_000 } })).toEqual({
      tokens: 250_000,
      source: 'run-override',
    });
  });

  it.each([['"300000"', '300000'], ['negative', -5], ['float', 1.5], ['zero', 0], ['null', null]])(
    'falls back to the default with a warning for an invalid override (%s)',
    (_label, value) => {
      const c = getResumeCeiling({ session_resume: { enabled: true, max_context_tokens: value } });
      expect(c.tokens).toBe(400_000);
      expect(c.source).toBe('default');
      expect(c.warning).toContain('max_context_tokens');
    },
  );

  it('an invalid max_context_tokens does not break the other run_config axes', () => {
    const rc = getRunConfig({
      HARMONY_RUN_CONFIG_JSON: b64({ session_resume: { enabled: true, max_context_tokens: 'lots' }, model: { default: 'claude-opus-5-5' } }),
    });
    expect(isSessionResumeEnabled(rc)).toBe(true);
    expect(RunConfigSchema.safeParse(rc).success).toBe(true);
    expect((rc as { model?: { default?: string } }).model?.default).toBe('claude-opus-5-5');
    expect(getResumeCeiling(rc).warning).toBeDefined();
  });

  it('getResumeCeilingFromEnv reads the worker env and never throws on a malformed run_config', () => {
    expect(
      getResumeCeilingFromEnv({ HARMONY_RUN_CONFIG_JSON: b64({ session_resume: { enabled: true, max_context_tokens: 123_000 } }) }),
    ).toEqual({ tokens: 123_000, source: 'run-override' });
    const bad = getResumeCeilingFromEnv({ HARMONY_RUN_CONFIG_JSON: Buffer.from('not json').toString('base64') });
    expect(bad.tokens).toBe(400_000);
    expect(bad.source).toBe('default');
    expect(bad.warning).toContain('run_config unreadable');
    expect(getResumeCeilingFromEnv({})).toEqual({ tokens: 400_000, source: 'default' });
  });
});
