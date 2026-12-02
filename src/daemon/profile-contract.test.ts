import { channelEnv } from './fixtures/channel-env.js';
// B-696 cross-file drift guard: the shipped launch-profile template must speak the container
// ENTRYPOINT's mode contract. provision.sh dispatches on its FIRST argument (`shell | headless
// <prompt>`), so the token right after the image name in the launch template MUST be one of
// provision.sh's real modes — the original template passed `claude` there, which provision.sh
// rejects as an unknown mode. Both files are read from disk so either side drifting breaks CI.

import { describe, it, expect } from 'vitest';
import {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  lstatSync,
  readlinkSync,
  existsSync,
  utimesSync,
  truncateSync,
  chmodSync,
  readdirSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
// B-929: the drift guard now renders the template with the REAL renderer and the REAL schema
// default, rather than only pattern-matching the raw text.
import { renderTemplate } from './config.js';
import { WORKER_IMAGE_DEFAULT } from '../config/deployment-config.js';
import { LEGACY_LOCAL_DOCKER_LAUNCH } from './local-docker-legacy-launch.js';
import { installDarwinStatShim } from '../test/darwin-stat-shim.js';

// B-1030: on macOS, put a GNU-`stat -c` shim first on PATH before any harness below builds its env
// (every env reads process.env.PATH at call time). A no-op on Linux, so CI keeps real GNU stat.
installDarwinStatShim();

// --- B-869/B-826: hermetic-test capability probe -----------------------------------------------
// AC1 of B-869 requires that a clean checkout either goes GREEN or announces an environment-driven
// skip LOUDLY, with a reason — never a silent false pass or an environment-dependent red. The ~14
// describe blocks below that shell out to entrypoint.sh/provision.sh/cloud-worker-launch.sh/
// docker-worker-reap.sh (via execFileSync('bash', ...), directly or through this file's own
// runEntrypoint()) need a real bash interpreter plus `git` and `jq` on PATH — those scripts call
// both. The predicates below key STRICTLY on capability (what's actually resolvable on this host),
// NEVER on any individual test's own expected outcome — a probe keyed on "would this assertion
// pass" could paper over a real regression by skipping past it; a probe keyed on capability can't.
function detectBashVersion(): { major: number; minor: number } | undefined {
  try {
    const out = execFileSync(
      'bash',
      ['-c', 'printf "%s.%s" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}"'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const [major, minor] = out.split('.').map((part) => Number.parseInt(part, 10));
    if (Number.isNaN(major) || Number.isNaN(minor)) return undefined;
    return { major, minor };
  } catch {
    return undefined;
  }
}

function commandAvailable(cmd: string): boolean {
  try {
    execFileSync('bash', ['-lc', `command -v ${cmd}`], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const BASH_VERSION = detectBashVersion();
const GIT_AVAILABLE = commandAvailable('git');
const JQ_AVAILABLE = commandAvailable('jq');

/** Whether this host can run the subprocess-spawning describe blocks at all. Gating on this alone
 *  (never on a symptom) means a host missing bash/git/jq skips loudly instead of failing red, and
 *  a host that HAS them always actually exercises the scripts — this can't silently degrade into
 *  testing nothing while still reporting green. */
const SUBPROCESS_CAPABLE = BASH_VERSION !== undefined && GIT_AVAILABLE && JQ_AVAILABLE;

/** B-1077: provision.sh now launches every leg through `node "$PLUGIN_DIR/dist/bin/harmony.js" agent
 *  argv` (the adapter registry), so a PLUGIN_DIR with no bundle at all can no longer launch. The
 *  B-718/B-772 harnesses below used a nonexistent `/fake/plugin` precisely so every OTHER accessor
 *  call (`model read-handoff`, `model context-budget`, `leg-cost ...`) fails and degrades. This stub
 *  keeps that exactly — every non-`agent` call exits 1 with no stdout, as the missing bundle did —
 *  while forwarding `agent ...` to the REAL built CLI, so the launch command is the adapter's own. */
const AGENT_ONLY_PLUGIN_DIR = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'b1077-agent-only-plugin-'));
  const realCli = fileURLToPath(new URL('../../dist/bin/harmony.js', import.meta.url));
  mkdirSync(join(dir, 'dist', 'bin'), { recursive: true });
  writeFileSync(
    join(dir, 'dist', 'bin', 'harmony.js'),
    [
      "const argv = process.argv.slice(2);",
      "if (argv[0] !== 'agent') process.exit(1);",
      "const r = require('node:child_process').spawnSync(process.execPath, [" + JSON.stringify(realCli) + ", ...argv], { stdio: 'inherit' });",
      'process.exit(r.status ?? 1);',
      '',
    ].join('\n'),
  );
  return dir;
})();

/** B-826: stock macOS ships bash 3.2 (frozen there since 2007 at the GPLv3 license boundary) and
 *  that version has a real, version-specific bug this ticket fixes around (bash <4 uses byte 0x01
 *  internally as its own quote-removal escape marker, corrupting an IFS split on that byte — see
 *  container/entrypoint.sh's B-869/B-826 comment). Proving the fix on a REAL bash <4 interpreter
 *  needs one to be present; this sandbox's own `bash` may not be one (checked once, below), so the
 *  case gated on this constant honestly SKIPS rather than claiming proof it cannot make good on. */
const BASH_LT_4 = BASH_VERSION !== undefined && BASH_VERSION.major < 4;

const profilePath = fileURLToPath(
  new URL('../../container/daemon-profile.example.json', import.meta.url),
);
const provisionPath = fileURLToPath(new URL('../../container/provision.sh', import.meta.url));

// B-929: the launch template no longer carries a LITERAL image name — it carries the
// {worker_image} placeholder, substituted per deployment from the deployment config's top-level
// `worker_image` (src/config/deployment-config.ts, default 'harmony-build-env'). The guard is
// re-keyed onto the placeholder so its ORIGINAL intent is intact: the token right after the image
// must still be a real provision.sh mode. The RENDERED half is asserted separately below (render
// the template and check both that the default image appears and that the mode still follows it) —
// so a drift that breaks the substitution, not just the raw text, still fails CI.
const IMAGE_TOKEN = '{worker_image}';
const WORKER_IMAGE_DEFAULT_LITERAL = 'harmony-build-env';

/** The token the container ENTRYPOINT receives as its first argument: the word immediately
 *  following the image token in the docker run command line. */
function modeTokenAfter(launch: string, imageToken: string): string | undefined {
  const words = launch.split(/\s+/);
  const imageIndex = words.indexOf(imageToken);
  expect(imageIndex).toBeGreaterThanOrEqual(0); // the template must still launch the known image
  return words[imageIndex + 1];
}

/** The RAW-template form: keyed on the {worker_image} placeholder. */
function modeTokenAfterImage(launch: string): string | undefined {
  return modeTokenAfter(launch, IMAGE_TOKEN);
}

/** provision.sh's REAL modes: the literal labels of its `case "$MODE" in` dispatch. */
function provisionModes(script: string): string[] {
  const caseBlock = /case\s+"\$MODE"\s+in\n([\s\S]*?)\nesac/.exec(script);
  if (!caseBlock) return [];
  const modes: string[] = [];
  for (const line of caseBlock[1].split('\n')) {
    const label = /^\s*([a-z][a-z0-9_-]*)\)/.exec(line);
    if (label) modes.push(label[1]);
  }
  return modes;
}

// B-718: same-conduction resume discovery + best-effort --resume-with-cold-fallback (AC5) — the
// block EXECUTED here is extracted VERBATIM from provision.sh's real headless branch, never
// hand-retyped, matching this file's own "prose-pinned tests alone are not trusted" discipline
// (see the cloud-worker-launch.sh EXECUTED describe block's header comment for the same rationale).
describe.skipIf(!SUBPROCESS_CAPABLE)('provision.sh: B-718 resume discovery + AC5 best-effort cold-start fallback', () => {
  const provisionScriptForResume = readFileSync(provisionPath, 'utf8');

  /** Extract the B-718/B-772 block verbatim: from its own header comment through the closing
   *  `exit "$LEG_EXIT"` line (B-772 round 2 renamed the exit-code variable when the bounded
   *  model-switch loop replaced the old single resume-or-cold dispatch), EXCLUDING the case-arm's
   *  own trailing `;;` (the harness supplies its own script framing instead of a `case` statement). */
  function extractResumeBlock(): string {
    const startMarker =
      '# --- B-718: same-conduction resume discovery + best-effort --resume wiring (AC5). -----------';
    const endMarker = 'exit "$LEG_EXIT"';
    const start = provisionScriptForResume.indexOf(startMarker);
    expect(start).toBeGreaterThanOrEqual(0);
    const endAt = provisionScriptForResume.indexOf(endMarker, start);
    expect(endAt).toBeGreaterThan(start);
    return provisionScriptForResume.slice(start, endAt + endMarker.length);
  }

  /** B-772: PLUGIN_DIR the real repo root — needed by any test that wants the switch loop's `node
   *  .../harmony.js model ...` calls to hit the REAL committed dist (handoff read/write/clear,
   *  check-alias, context-budget), rather than the harness's default fake, ENOENT-and-degrade
   *  `/fake/plugin` (which every PRE-EXISTING resume/model-flag test below relies on continuing to
   *  degrade harmlessly — seereadResumeBlock's own default). */
  const REAL_PLUGIN_DIR = fileURLToPath(new URL('../../', import.meta.url));

  function runResumeBlock(
    env: NodeJS.ProcessEnv,
    opts: { fakeClaudeDir?: string; homeDir?: string; pluginDir?: string } = {},
  ): { status: number | null; stdout: string; stderr: string; homeDir: string } {
    const scriptDir = mkdtempSync(join(tmpdir(), 'b718-provision-resume-'));
    let homeDir = opts.homeDir;
    if (!homeDir) {
      homeDir = join(scriptDir, 'home');
      mkdirSync(homeDir, { recursive: true });
    }

    const block = extractResumeBlock();
    const scriptFile = join(scriptDir, 'harness.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `PLUGIN_DIR="${opts.pluginDir ?? AGENT_ONLY_PLUGIN_DIR}"`,
        'PROMPT="do the leg"',
        block,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );

    const pathPrefix = opts.fakeClaudeDir ? `${opts.fakeClaudeDir}:` : '';
    try {
      const stdout = execFileSync('bash', [scriptFile], {
        env: { ...env, HOME: homeDir, PATH: `${pathPrefix}${process.env.PATH}` },
      });
      return { status: 0, stdout: stdout.toString(), stderr: '', homeDir };
    } catch (err) {
      const e = err as { status: number | null; stdout?: Buffer | string; stderr?: Buffer | string };
      return {
        status: e.status,
        stdout: (e.stdout ?? '').toString(),
        stderr: (e.stderr ?? '').toString(),
        homeDir,
      };
    }
  }

  function writeSession(homeDir: string, sessionId: string, mtimeOffsetMs = 0): void {
    const slugDir = join(homeDir, '.claude', 'projects', '-workspace-workspace');
    mkdirSync(slugDir, { recursive: true });
    const file = join(slugDir, `${sessionId}.jsonl`);
    writeFileSync(file, '{}\n');
    if (mtimeOffsetMs !== 0) {
      const t = new Date(Date.now() + mtimeOffsetMs);
      utimesSync(file, t, t);
    }
  }

  function enabledRunConfigEnv(): NodeJS.ProcessEnv {
    return {
      HARMONY_RUN_CONFIG_JSON: Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
        'base64',
      ),
    };
  }

  /** This smoke test's whole point is de-risking against the REAL claude CLI's actual rejection
   *  signature (see the test body) — it must not run against a stub. CI has no `claude` binary at
   *  all, so `claude --resume <id>` there fails with "claude: command not found", a shell-launch
   *  failure with no bearing on AC5 (a resume ATTACH failure). Skip where there is no real CLI to
   *  observe; this stays a live/container-only de-risk check, matching checklist item 1 (still
   *  unchecked — it's understood to require a genuine live run, not CI). */
  function hasRealClaudeCli(): boolean {
    try {
      execFileSync('bash', ['-lc', 'command -v claude'], { stdio: 'pipe' });
      return true;
    } catch {
      return false;
    }
  }
  const CLAUDE_CLI_AVAILABLE = hasRealClaudeCli();

  it.skipIf(!CLAUDE_CLI_AVAILABLE)('B-718 de-risk smoke test (LIVE, real claude CLI — step 1 of the ticket work list): a session id the CLI does not recognize fails FAST on stderr with "No conversation found with session ID", and the block correctly detects it and attempts the cold fallback', (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'b718-provision-resume-live-'));
    const homeDir = join(dir, 'home');
    mkdirSync(homeDir, { recursive: true });
    // A syntactically-real but locally-unknown session id — the REAL claude CLI (resolved from
    // the real PATH, no stub) will not find it in its own local session index, live-reproducing
    // the exact failure signature this block's grep keys on (confirmed via a direct standalone
    // `claude --resume <bad-id>` invocation during this ticket's build — see the build report).
    writeSession(homeDir, '00000000-0000-0000-0000-000000000000');

    const block = extractResumeBlock();
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`,
        'PROMPT="say hi"',
        block,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );

    let result: { status: number | null; stdout: string; stderr: string };
    try {
      const stdout = execFileSync('bash', [scriptFile], {
        env: { ...enabledRunConfigEnv(), HOME: homeDir, PATH: process.env.PATH },
        timeout: 60_000,
      });
      result = { status: 0, stdout: stdout.toString(), stderr: '' };
    } catch (err) {
      const e = err as { status: number | null; stdout?: Buffer | string; stderr?: Buffer | string };
      result = { status: e.status, stdout: (e.stdout ?? '').toString(), stderr: (e.stderr ?? '').toString() };
    }

    const combined = result.stdout + result.stderr;
    // B-1030: a live test needs a logged-in CLI. A CLI that is installed but not logged in (seen on
    // a developer Mac) answers the --resume attempt with "Not logged in" instead of the session
    // lookup failure, so there is nothing to de-risk: skip, keyed only on the CLI's own output.
    // A logged-out cold attempt AFTER a real "No conversation found" is the expected sandbox shape
    // (see below) and still runs the assertions.
    if (combined.includes('Not logged in') && !combined.includes('No conversation found with session ID')) {
      console.log('B-718 de-risk smoke test skipped: the claude CLI is installed but not logged in ("Not logged in").');
      ctx.skip();
      return;
    }
    expect(combined).toContain('B-718: attempting to resume prior session 00000000-0000-0000-0000-000000000000');
    expect(combined).toContain('No conversation found with session ID');
    expect(combined).toContain(
      'B-718: --resume 00000000-0000-0000-0000-000000000000 failed to attach (exit 1; see stderr above) — falling back to a COLD start.',
    );
    // The block DID transition to a cold attempt (a second, --resume-less claude invocation) —
    // this sandbox's real claude CLI has no usable auth for an actual model turn, so the cold
    // attempt itself fails too ("Not logged in"), but critically NOT with the resume-failure
    // signature again — proving the fallback truly dropped --resume rather than retrying it.
    const secondFailureIsResumeShaped =
      combined.indexOf('No conversation found with session ID') !==
      combined.lastIndexOf('No conversation found with session ID');
    expect(secondFailureIsResumeShaped).toBe(false);
  }, 60_000);

  it('falls back to a cold start on a resume failure with an UNRECOGNIZED error signature (B-718 AC5 broadened — the gate is a bare nonzero exit code, not a specific stderr string)', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      [
        '#!/usr/bin/env bash',
        'if printf \'%s\n\' "$@" | grep -q -- --resume; then',
        '  echo "some never-before-seen CLI error we do not recognize" >&2',
        '  exit 3',
        'fi',
        'echo COLD_STARTED',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
    writeSession(dir, 'fake-id');

    const block = extractResumeBlock();
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'exec 2>&1', // merge stderr into stdout so a successful (exit 0) cold fallback still lets the test observe the logged fallback line
        `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`,
        'PROMPT="do it"',
        block,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const combined = execFileSync('bash', [scriptFile], {
      env: { ...enabledRunConfigEnv(), HOME: dir, PATH: `${claudeStub}:${process.env.PATH}` },
    }).toString();

    expect(combined).toContain('COLD_STARTED');
    expect(combined).toContain('some never-before-seen CLI error we do not recognize'); // dumped verbatim
    expect(combined).toContain('failed to attach (exit 3; see stderr above) — falling back to a COLD start.');
  });

  it('discovers the NEWEST session by mtime when multiple prior legs left session files', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      [
        '#!/usr/bin/env bash',
        'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
        '  RESUME_ARG="$(printf \'%s\\n\' "$@" | grep -A1 -- --resume | tail -1)"',
        '  echo "RESUMED_WITH=$RESUME_ARG"',
        '  exit 0',
        'fi',
        'echo COLD_STARTED',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
    writeSession(dir, 'sess-older', -60_000);
    writeSession(dir, 'sess-newer', 0);
    const result = runResumeBlock(enabledRunConfigEnv(), { fakeClaudeDir: claudeStub, homeDir: dir });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('RESUMED_WITH=sess-newer');
  });

  it('falls back to a cold start and exits 0 on a "No conversation found" resume failure, with the fallback logged', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      [
        '#!/usr/bin/env bash',
        'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
        '  echo "No conversation found with session ID: fake-id" >&2',
        '  exit 1',
        'fi',
        'echo COLD_STARTED',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
    writeSession(dir, 'fake-id');

    const block = extractResumeBlock();
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      ['#!/usr/bin/env bash', 'set -euo pipefail', `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`, 'PROMPT="do it"', block, ''].join(
        '\n',
      ),
      { mode: 0o700 },
    );
    const stdout = execFileSync('bash', [scriptFile], {
      env: { ...enabledRunConfigEnv(), HOME: dir, PATH: `${claudeStub}:${process.env.PATH}` },
    }).toString();

    expect(stdout).toContain('COLD_STARTED');
    expect(stdout).not.toContain('RESUMED_WITH');
  });

  it('ALSO falls back on a resume that attached fine but whose REAL WORK then failed for an unrelated reason — the exit-code gate cannot distinguish attach failure from work failure by design (B-718 AC5, broadened per release reshape #2: never fail the leg beats preserving that distinction)', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      [
        '#!/usr/bin/env bash',
        'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
        '  echo "some unrelated real build failure" >&2',
        '  exit 7',
        'fi',
        'echo COLD_STARTED',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
    writeSession(dir, 'fake-id');

    const block = extractResumeBlock();
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'exec 2>&1', // merge stderr into stdout so a successful (exit 0) cold fallback still lets the test observe the logged fallback line
        `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`,
        'PROMPT="do it"',
        block,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    let status: number | null = 0;
    let stdout: string;
    try {
      stdout = execFileSync('bash', [scriptFile], {
        env: { ...enabledRunConfigEnv(), HOME: dir, PATH: `${claudeStub}:${process.env.PATH}` },
      }).toString();
    } catch (err) {
      const e = err as { status: number | null; stdout?: Buffer | string };
      status = e.status;
      stdout = (e.stdout ?? '').toString();
    }

    expect(status).toBe(0); // the COLD attempt's exit code — the leg is never failed on a resume-side error
    expect(stdout).toContain('COLD_STARTED'); // falls back even though this wasn't an attach failure
    expect(stdout).toContain('some unrelated real build failure'); // dumped verbatim, never hidden
    expect(stdout).toContain('failed to attach (exit 7; see stderr above) — falling back to a COLD start.');
  });

  it('succeeds straight through with no fallback when the resume attaches AND the work succeeds', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      [
        '#!/usr/bin/env bash',
        'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
        '  echo "RESUME_SUCCEEDED"',
        '  exit 0',
        'fi',
        'echo COLD_STARTED',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
    writeSession(dir, 'fake-id');
    const rerun = runResumeBlock(enabledRunConfigEnv(), { fakeClaudeDir: claudeStub, homeDir: dir });
    expect(rerun.status).toBe(0);
    expect(rerun.stdout).toContain('RESUME_SUCCEEDED');
    expect(rerun.stdout).not.toContain('COLD_STARTED');
  });

  it('never attempts --resume, straight to cold start, when session_resume is disabled (default)', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      [
        '#!/usr/bin/env bash',
        'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
        '  echo "RESUMED_UNEXPECTEDLY"',
        '  exit 0',
        'fi',
        'echo COLD_STARTED',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
    writeSession(dir, 'fake-id');

    const block = extractResumeBlock();
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      ['#!/usr/bin/env bash', 'set -euo pipefail', `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`, 'PROMPT="do it"', block, ''].join(
        '\n',
      ),
      { mode: 0o700 },
    );
    const stdout = execFileSync('bash', [scriptFile], {
      env: { HOME: dir, PATH: `${claudeStub}:${process.env.PATH}` }, // no run-config at all
    }).toString();

    expect(stdout).toContain('COLD_STARTED');
    expect(stdout).not.toContain('RESUMED_UNEXPECTEDLY');
  });

  it('never attempts --resume when the current conduction has no prior session at all', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      [
        '#!/usr/bin/env bash',
        'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
        '  echo "RESUMED_UNEXPECTEDLY"',
        '  exit 0',
        'fi',
        'echo COLD_STARTED',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const result = runResumeBlock(enabledRunConfigEnv(), { fakeClaudeDir: claudeStub });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('COLD_STARTED');
    expect(result.stdout).not.toContain('RESUMED_UNEXPECTEDLY');
  });

  it('passes CLAUDE_HEADLESS_FLAGS through unchanged on the cold path (no session to resume)', () => {
    const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
    writeFileSync(
      join(claudeStub, 'claude'),
      ['#!/usr/bin/env bash', 'echo "ARGS=$*"', 'exit 0', ''].join('\n'),
      { mode: 0o755 },
    );
    const result = runResumeBlock(
      { ...enabledRunConfigEnv(), CLAUDE_HEADLESS_FLAGS: '--some-extra-flag' },
      { fakeClaudeDir: claudeStub },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--some-extra-flag');
  });

  // B-772: HARMONY_MODEL -> --model "$HARMONY_MODEL" appended to EXTRA_HEADLESS_FLAGS, guarded
  // exactly like the --resume wiring above. Reuses this same extracted block (the guard lives
  // between EXTRA_HEADLESS_FLAGS' own construction and the cold-start exec line, well inside the
  // B-718 marker range) — no new extraction helper needed.
  describe('B-772: HARMONY_MODEL -> --model "$HARMONY_MODEL" guard', () => {
    function fakeArgsEchoClaude(): string {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        ['#!/usr/bin/env bash', 'echo "ARGS=$*"', 'exit 0', ''].join('\n'),
        { mode: 0o755 },
      );
      return claudeStub;
    }

    it('appends --model "$HARMONY_MODEL" on the cold-start path when HARMONY_MODEL is set', () => {
      const claudeStub = fakeArgsEchoClaude();
      const result = runResumeBlock(
        { HARMONY_MODEL: 'claude-sonnet-5' }, // no run-config at all -> cold start, no resume
        { fakeClaudeDir: claudeStub },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('--model claude-sonnet-5');
    });

    it('leaves the cold-start command byte-for-byte unchanged (no --model flag at all) when HARMONY_MODEL is unset', () => {
      const claudeStub = fakeArgsEchoClaude();
      const result = runResumeBlock({}, { fakeClaudeDir: claudeStub });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('--model');
    });

    it('leaves the cold-start command unchanged when HARMONY_MODEL is set but empty (empty behaves exactly like unset)', () => {
      const claudeStub = fakeArgsEchoClaude();
      const result = runResumeBlock({ HARMONY_MODEL: '' }, { fakeClaudeDir: claudeStub });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('--model');
    });

    it('also appends --model "$HARMONY_MODEL" on the --resume-attach path (same EXTRA_HEADLESS_FLAGS array)', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-fake-claude-resume-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
          '  echo "RESUME_ARGS=$*"',
          '  exit 0',
          'fi',
          'echo "COLD_ARGS=$*"',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b772-home-'));
      writeSession(dir, 'fake-id');
      const result = runResumeBlock(
        { ...enabledRunConfigEnv(), HARMONY_MODEL: 'claude-sonnet-5' },
        { fakeClaudeDir: claudeStub, homeDir: dir },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('RESUME_ARGS=');
      expect(result.stdout).toContain('--model claude-sonnet-5');
    });
  });

  // B-772 round 2: the bounded in-worker model-switch loop. Every test here uses REAL_PLUGIN_DIR so
  // the loop's `node .../harmony.js model ...` calls hit the actual committed dist (handoff
  // read/check-alias/clear-handoff/context-budget) — a fake PLUGIN_DIR (as every pre-existing test
  // above uses) degrades those calls to "no request pending", which would silently defeat these
  // tests' whole point.
  describe('B-772 round 2: bounded model-switch loop (EXECUTED, real dist accessor)', () => {
    /** Merges stderr into stdout (`exec 2>&1`) so the loop's own logged lines (re-invoking .../
     *  rejecting .../ hit its iteration bound) are observable even on a clean (exit 0) run —
     *  runResumeBlock only captures stderr on the execFileSync error path, which every one of
     *  these tests' scripts avoids by construction (the fake claude below always exits 0). */
    function runLoopCombined(env: NodeJS.ProcessEnv, fakeClaudeDir: string): string {
      const block = extractResumeBlock();
      const scriptDir = mkdtempSync(join(tmpdir(), 'b772-loop-combined-'));
      const homeDir = join(scriptDir, 'home');
      mkdirSync(homeDir, { recursive: true });
      const scriptFile = join(scriptDir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'exec 2>&1',
          `PLUGIN_DIR="${REAL_PLUGIN_DIR}"`,
          'PROMPT="do it"',
          block,
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      return execFileSync('bash', [scriptFile], {
        env: { ...env, HOME: homeDir, PATH: `${fakeClaudeDir}:${process.env.PATH}` },
      }).toString();
    }


    function fakeSwitchingClaude(opts: {
      /** Alias to request a switch to, or null to request no switch at all this invocation. */
      requestSwitchTo: string | null;
    }): string {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-loop-fake-claude-'));
      const harmonyJs = join(REAL_PLUGIN_DIR, 'dist', 'bin', 'harmony.js');
      const requestLine = opts.requestSwitchTo
        ? `node "${harmonyJs}" model request-switch "${opts.requestSwitchTo}" >&2 || true`
        : '';
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'echo "INVOKED model=${HARMONY_MODEL:-<unset>} args=$*"',
          requestLine,
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      return claudeStub;
    }

    it('one valid handoff ends this container leg for daemon relaunch without a second invocation', () => {
      // The agent requests claude-opus-5 once; the daemon owns the next leg and model override.
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-loop-fake-claude-'));
      const harmonyJs = join(REAL_PLUGIN_DIR, 'dist', 'bin', 'harmony.js');
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'echo "INVOKED model=${HARMONY_MODEL:-<unset>} args=$*"',
          'COUNTER_FILE="$HOME/.b772-test-invocation-count"',
          'COUNT=0',
          '[ -f "$COUNTER_FILE" ] && COUNT="$(cat "$COUNTER_FILE")"',
          'COUNT=$((COUNT + 1))',
          'echo "$COUNT" > "$COUNTER_FILE"',
          'if [ "$COUNT" -eq 1 ]; then',
          `  node "${harmonyJs}" model request-switch claude-opus-5 >&2 || true`,
          'fi',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const combined = runLoopCombined({ HARMONY_MODEL: 'claude-sonnet-5' }, claudeStub);
      expect(combined).toContain('INVOKED model=claude-sonnet-5');
      expect(combined).not.toContain('INVOKED model=claude-opus-5');
      expect(combined.split('INVOKED').length - 1).toBe(1);
      expect(combined).toContain("B-1050: model handoff to 'claude-opus-5' was recorded; ending this leg for daemon relaunch");
    });

    it('an invalid alias is rejected: logs, does NOT loop further, and the first turn\'s exit code stands', () => {
      // `harmony model request-switch` itself already refuses to WRITE an invalid alias (tested in
      // src/cli/commands/model.test.ts) — so to exercise provision.sh's OWN defense-in-depth
      // check-alias validation (the ticket's explicit ask: "never trust this turn's own request
      // blindly"), this fake claude writes the handoff file DIRECTLY, bypassing that CLI guard
      // entirely, as a hand-crafted/corrupted request would.
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-loop-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'echo "INVOKED model=${HARMONY_MODEL:-<unset>} args=$*"',
          'mkdir -p "$HOME/.harmony"',
          'printf \'{"requested_model":"not-a-real-model"}\' > "$HOME/.harmony/model-handoff-request.json"',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const combined = runLoopCombined({ HARMONY_MODEL: 'claude-sonnet-5' }, claudeStub);
      expect(combined.split('INVOKED').length - 1).toBe(1); // never re-invoked
      expect(combined).toContain("handoff requested model 'not-a-real-model', which is NOT in the canonical allowlist");
      expect(combined).toContain('rejecting and NOT looping further');
    });

    it(
      'a valid handoff exits after one invocation instead of entering the legacy bounded loop',
      () => {
        // A container handoff is consumed by the daemon. It must never invoke the agent twice in
        // one leg, even when each fresh invocation would request the same switch again.
        const claudeStub = fakeSwitchingClaude({ requestSwitchTo: 'claude-opus-5' });
        const combined = runLoopCombined({ HARMONY_MODEL: 'claude-sonnet-5' }, claudeStub);
        expect(combined.split('INVOKED').length - 1).toBe(1);
        expect(combined).toContain("B-1050: model handoff to 'claude-opus-5' was recorded");
        expect(combined).not.toContain('model-switch loop hit its 7-iteration bound');
      },
      // B-881: `model request-switch` (called once per iteration here, both by the fake claude AND
      // by provision.sh's own defense-in-depth check-alias re-validation) now takes a best-effort
      // live trip through getAuthenticatedContext before degrading — real subprocess Node startup
      // + that best-effort attempt across 7 iterations comfortably exceeds vitest's 5000ms default
      // test timeout even though every attempt itself resolves in well under a second (no
      // HARMONY_API_TOKEN / active project in this test's isolated HOME, so it fails synchronously,
      // fast — this is purely cumulative process-spawn overhead, not a hang).
      20_000,
    );

    it('the no-HARMONY_MODEL cold-start path is unaffected by the loop refactor (byte-for-byte, single invocation)', () => {
      const claudeStub = fakeSwitchingClaude({ requestSwitchTo: null });
      const combined = runLoopCombined({}, claudeStub);
      expect(combined).toContain('INVOKED model=<unset>');
      expect(combined).not.toContain('--model');
      expect(combined.split('INVOKED').length - 1).toBe(1);
    });
  });

  // B-1167: a stop (TERM) during a resumed or switched run must start NO further agent invocation.
  // `claude -p` exits 143 on SIGTERM, which the B-718 resume branch used to read as "failed to
  // attach" and answer with a COLD fallback agent launched during shutdown. These tests spawn the
  // harness ASYNC (execFileSync blocks), wait for the stub agent's "started" marker, then SIGTERM
  // the harness bash and read back how many agents were ever started.
  describe('B-1167: a stopped leg starts no further agent invocation (EXECUTED)', () => {
    /** Stub `claude`: logs each start to $B1167_INV. A --resume invocation (and, with
     *  $B1167_FIRST_SLOW=1, the FIRST invocation of any kind) writes the started marker and then
     *  sleeps (backgrounded + `wait` so a TERM trap can run); every other invocation exits 0
     *  at once so an unfixed script's extra agent never hangs the test. */
    function stubClaude(opts: { termExit: number; writeHandoff?: boolean }): string {
      const dir = mkdtempSync(join(tmpdir(), 'b1167-fake-claude-'));
      const harmonyJs = join(REAL_PLUGIN_DIR, 'dist', 'bin', 'harmony.js');
      const slowCondition = opts.writeHandoff
        ? '[ "$(wc -l < "$B1167_INV")" -eq 1 ]'
        : 'printf \'%s\\n\' "$@" | grep -q -- --resume';
      writeFileSync(
        join(dir, 'claude'),
        [
          '#!/usr/bin/env bash',
          'echo "$*" >> "$B1167_INV"',
          `if ${slowCondition}; then`,
          opts.writeHandoff
            ? `  node "${harmonyJs}" model request-switch claude-opus-5 >&2 || true`
            : '  :',
          '  SP=""',
          `  trap 'kill "$SP" 2>/dev/null; exit ${opts.termExit}' TERM`,
          '  ( for _ in $(seq 100); do sleep 0.2; done ) &',
          '  SP=$!',
          '  touch "$B1167_STARTED"',
          '  wait "$SP"',
          'fi',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      return dir;
    }

    async function runThenTerm(
      env: NodeJS.ProcessEnv,
      claudeDir: string,
      pluginDir: string,
      withSession: boolean,
    ): Promise<{ code: number | null; stderr: string; invocations: string[] }> {
      const dir = mkdtempSync(join(tmpdir(), 'b1167-run-'));
      const homeDir = join(dir, 'home');
      mkdirSync(homeDir, { recursive: true });
      if (withSession) writeSession(homeDir, 'sess-b1167');
      const inv = join(dir, 'invocations');
      const started = join(dir, 'started');
      writeFileSync(inv, '');
      const scriptFile = join(dir, 'harness.sh');
      writeFileSync(
        scriptFile,
        ['#!/usr/bin/env bash', 'set -euo pipefail', `PLUGIN_DIR="${pluginDir}"`, 'PROMPT="do it"', extractResumeBlock(), ''].join('\n'),
        { mode: 0o700 },
      );
      const child = spawn('bash', [scriptFile], {
        env: {
          ...env,
          HOME: homeDir,
          PATH: `${claudeDir}:${process.env.PATH}`,
          B1167_INV: inv,
          B1167_STARTED: started,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d.toString()));
      const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
      for (let i = 0; i < 150 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(started)).toBe(true);
      child.kill('SIGTERM');
      const code = await exited;
      // Let any (buggy) extra agent finish writing its invocation line before counting.
      await new Promise((r) => setTimeout(r, 300));
      const invocations = readFileSync(inv, 'utf8').split('\n').filter(Boolean);
      return { code, stderr, invocations };
    }

    it('(a) TERM during the resume attempt: ONE invocation, exit 143, no "failed to attach" and no cold fallback', async () => {
      const r = await runThenTerm(enabledRunConfigEnv(), stubClaude({ termExit: 143 }), AGENT_ONLY_PLUGIN_DIR, true);
      expect(r.invocations).toHaveLength(1);
      expect(r.invocations[0]).toContain('--resume');
      expect(r.code).toBe(143);
      expect(r.stderr).not.toContain('failed to attach');
      expect(r.stderr).not.toContain('falling back to a COLD start');
      expect(r.stderr).toContain('B-1167: stop received');
    }, 30_000);

    it('(b) the flag is primary: an agent that exits 1 on TERM still yields ONE invocation and exit 143', async () => {
      const r = await runThenTerm(enabledRunConfigEnv(), stubClaude({ termExit: 1 }), AGENT_ONLY_PLUGIN_DIR, true);
      expect(r.invocations).toHaveLength(1);
      expect(r.code).toBe(143);
      expect(r.stderr).not.toContain('failed to attach');
      expect(r.stderr).not.toContain('falling back to a COLD start');
    }, 30_000);

    it('(c) no model-switch iteration after a stop: a pending valid handoff is not acted on (exit 143)', async () => {
      // First (cold) invocation files a valid switch request, then is TERMed.
      const r = await runThenTerm(
        { HARMONY_MODEL: 'claude-sonnet-5' },
        stubClaude({ termExit: 0, writeHandoff: true }),
        REAL_PLUGIN_DIR,
        false,
      );
      expect(r.invocations).toHaveLength(1);
      // bash's `wait` returns 143 the instant the trapped TERM fires (before the agent is reaped), so
      // the cold branch's pre-existing nonzero-exit line ends the leg with 143: the stop code, and
      // nothing further started. (Guards 2 and 3 are pinned by (e) and (f) below, where the signal
      // lands between invocations and `wait` is not interrupted.)
      expect(r.code).toBe(143);
      expect(r.stderr).not.toContain('model-switch handoff');
    }, 30_000);

    /** Guards 2 and 3 only run for a signal that lands while the script is NOT blocked in `wait` (which
     *  otherwise returns the interrupted 143 and ends the leg through the pre-existing nonzero-exit line).
     *  A fake harmony.js delivers the TERM at a precise point BETWEEN invocations: while the script is in
     *  a foreground `node` call, bash defers the trap until that call returns. `$B1167_TERM_ON` names the
     *  harmony subcommand (first two argv words) on which the fake TERMs the harness. */
    function runWithTermBetweenInvocations(termOn: string): { status: number | null; stderr: string; invocations: string[] } {
      const dir = mkdtempSync(join(tmpdir(), 'b1167-between-'));
      const homeDir = join(dir, 'home');
      mkdirSync(homeDir, { recursive: true });
      const pluginDir = join(dir, 'plugin');
      mkdirSync(join(pluginDir, 'dist', 'bin'), { recursive: true });
      writeFileSync(
        join(pluginDir, 'dist', 'bin', 'harmony.js'),
        [
          // `agent ...` (the launch command) is forwarded to the REAL built CLI, as AGENT_ONLY_PLUGIN_DIR does.
          "if (process.argv[2] === 'agent') {",
          "  const r = require('node:child_process').spawnSync(process.execPath, [" +
            JSON.stringify(join(REAL_PLUGIN_DIR, 'dist', 'bin', 'harmony.js')) +
            ", ...process.argv.slice(2)], { stdio: 'inherit' });",
          '  process.exit(r.status ?? 1);',
          '}',
          "const words = process.argv.slice(2, 4).join(' ');",
          "if (words === process.env.B1167_TERM_ON) process.kill(Number(process.env.B1167_HARNESS_PID), 'SIGTERM');",
          "if (words === 'model read-handoff') process.stdout.write('claude-opus-5\\n');",
          '',
        ].join('\n'),
      );
      const claudeDir = mkdtempSync(join(tmpdir(), 'b1167-fake-claude-'));
      const inv = join(dir, 'invocations');
      writeFileSync(inv, '');
      writeFileSync(join(claudeDir, 'claude'), '#!/usr/bin/env bash\necho "$*" >> "$B1167_INV"\nexit 0\n', { mode: 0o755 });
      const scriptFile = join(dir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'export B1167_HARNESS_PID=$$',
          `PLUGIN_DIR="${pluginDir}"`,
          'PROMPT="do it"',
          extractResumeBlock(),
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      const r = spawnSync('bash', [scriptFile], {
        env: {
          HOME: homeDir,
          PATH: `${claudeDir}:${process.env.PATH}`,
          HARMONY_MODEL: 'claude-sonnet-5',
          HARMONY_CONDUCTION_ID: 'conduction-b1167',
          B1167_INV: inv,
          B1167_TERM_ON: termOn,
        },
        encoding: 'utf8',
      });
      return { status: r.status, stderr: r.stderr, invocations: readFileSync(inv, 'utf8').split('\n').filter(Boolean) };
    }

    it('(e) guard 2: a TERM landing after an agent exited 0 (while its cost is recorded) starts no model-switch iteration', () => {
      const r = runWithTermBetweenInvocations('leg-cost record');
      expect(r.invocations).toHaveLength(1);
      // The agent finished cleanly, so the leg keeps its 0; it just starts nothing further.
      expect(r.status).toBe(0);
      expect(r.stderr).toContain('B-1167: stop received — starting no further agent invocation (exit 0).');
      expect(r.stderr).not.toContain('model-switch handoff');
    }, 30_000);

    it('(f) guard 3: a TERM landing after a valid switch request was validated starts no further iteration (exit 143)', () => {
      const r = runWithTermBetweenInvocations('model check-alias');
      expect(r.invocations).toHaveLength(1);
      expect(r.status).toBe(143);
      expect(r.stderr).toContain('B-1167: stop received — starting no further agent invocation (exit 143).');
    }, 30_000);

    it('(d) positive control: a resume attempt that exits 1 with NO signal still falls back to a cold start', () => {
      const dir = mkdtempSync(join(tmpdir(), 'b1167-ctl-'));
      const homeDir = join(dir, 'home');
      mkdirSync(homeDir, { recursive: true });
      writeSession(homeDir, 'sess-b1167');
      const inv = join(dir, 'invocations');
      const claudeDir = mkdtempSync(join(tmpdir(), 'b1167-fake-claude-'));
      writeFileSync(
        join(claudeDir, 'claude'),
        [
          '#!/usr/bin/env bash',
          'echo "$*" >> "$B1167_INV"',
          'if printf \'%s\\n\' "$@" | grep -q -- --resume; then exit 1; fi',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const scriptFile = join(dir, 'harness.sh');
      writeFileSync(
        scriptFile,
        ['#!/usr/bin/env bash', 'set -euo pipefail', 'exec 2>&1', `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`, 'PROMPT="do it"', extractResumeBlock(), ''].join('\n'),
        { mode: 0o700 },
      );
      const combined = execFileSync('bash', [scriptFile], {
        env: { ...enabledRunConfigEnv(), HOME: homeDir, PATH: `${claudeDir}:${process.env.PATH}`, B1167_INV: inv },
      }).toString();
      expect(readFileSync(inv, 'utf8').split('\n').filter(Boolean)).toHaveLength(2);
      expect(combined).toContain('failed to attach (exit 1; see stderr above) — falling back to a COLD start.');
      expect(combined).not.toContain('B-1167');
    });
  });

  // B-772 round 2: the narrowed session-resume guard (same-conduction half — provision.sh). NOT the
  // general model-switch case (that always cold-starts by construction); this is specifically "same
  // model, but the resumable session has grown too large for that model's context window". Uses
  // REAL_PLUGIN_DIR so `harmony model context-budget` returns a REAL numeric budget to compare
  // against — a fake PLUGIN_DIR (as most tests above use) makes the lookup fail and the guard
  // no-op (allow the resume attempt), which is the correct degrade but not what these tests probe.
  describe('B-772 round 2: same-conduction session-resume guard (context-budget, EXECUTED)', () => {
    function writeSizedSession(homeDir: string, sessionId: string, sizeBytes: number): void {
      const slugDir = join(homeDir, '.claude', 'projects', '-workspace-workspace');
      mkdirSync(slugDir, { recursive: true });
      const file = join(slugDir, `${sessionId}.jsonl`);
      writeFileSync(file, '');
      truncateSync(file, sizeBytes); // sparse-extend — fast, no real disk cost, real logical `stat` size
    }

    function fakeArgsEchoClaude(): string {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-budget-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        ['#!/usr/bin/env bash', 'echo "ARGS=$*"', 'exit 0', ''].join('\n'),
        { mode: 0o755 },
      );
      return claudeStub;
    }

    it('cold-starts instead of resuming when the resumable session exceeds the model\'s context budget', () => {
      const claudeStub = fakeArgsEchoClaude();
      const dir = mkdtempSync(join(tmpdir(), 'b772-budget-home-'));
      // claude-haiku-5-5's tabled budget is 60MB (src/config/run-config.ts) — one byte over trips the guard.
      writeSizedSession(dir, 'fake-id', 60 * 1024 * 1024 + 1);
      const result = runResumeBlock(
        { ...enabledRunConfigEnv(), HARMONY_MODEL: 'claude-haiku-5-5' },
        { fakeClaudeDir: claudeStub, homeDir: dir, pluginDir: REAL_PLUGIN_DIR },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('--resume');
      expect(result.stdout).toContain('ARGS=');
    });

    it('logs why it cold-started (session-resume guard) when the budget is exceeded', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-budget-fake-claude-combined-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        ['#!/usr/bin/env bash', 'echo "ARGS=$*"', 'exit 0', ''].join('\n'),
        { mode: 0o755 },
      );
      const block = extractResumeBlock();
      const scriptDir = mkdtempSync(join(tmpdir(), 'b772-budget-combined-'));
      const homeDir = join(scriptDir, 'home');
      mkdirSync(homeDir, { recursive: true });
      writeSizedSession(homeDir, 'fake-id', 60 * 1024 * 1024 + 1);
      const scriptFile = join(scriptDir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'exec 2>&1',
          `PLUGIN_DIR="${REAL_PLUGIN_DIR}"`,
          'PROMPT="do it"',
          block,
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      const combined = execFileSync('bash', [scriptFile], {
        env: {
          ...enabledRunConfigEnv(),
          HARMONY_MODEL: 'claude-haiku-5-5',
          HOME: homeDir,
          PATH: `${claudeStub}:${process.env.PATH}`,
        },
      }).toString();
      expect(combined).toContain('over model \'claude-haiku-5-5\'\'s');
      expect(combined).toContain('cold-starting instead of resuming (session-resume guard)');
    });

    it('still resumes normally when the session is WELL under the model\'s context budget', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-budget-fake-claude-small-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
          '  echo "RESUMED"',
          '  exit 0',
          'fi',
          'echo COLD_STARTED',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b772-budget-home-small-'));
      writeSession(dir, 'fake-id'); // tiny ('{}\n') — nowhere near any tabled budget
      const result = runResumeBlock(
        { ...enabledRunConfigEnv(), HARMONY_MODEL: 'claude-haiku-5-5' },
        { fakeClaudeDir: claudeStub, homeDir: dir, pluginDir: REAL_PLUGIN_DIR },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('RESUMED');
    });

    it('does not apply the guard at all when HARMONY_MODEL is unset (no model info to compare a budget against)', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b772-budget-fake-claude-nomodel-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
          '  echo "RESUMED"',
          '  exit 0',
          'fi',
          'echo COLD_STARTED',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b772-budget-home-nomodel-'));
      writeSizedSession(dir, 'fake-id', 60 * 1024 * 1024 + 1); // huge, but no model to compare against
      const result = runResumeBlock(enabledRunConfigEnv(), {
        fakeClaudeDir: claudeStub,
        homeDir: dir,
        pluginDir: REAL_PLUGIN_DIR,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('RESUMED');
    });

    // B-1527: the token ceiling, after the byte guard. Session files carry a real main-turn record
    // whose usage is the measured context; the REAL dist decides.
    function writeTokenSession(homeDir: string, sessionId: string, contextTokens: number | null): void {
      const slugDir = join(homeDir, '.claude', 'projects', '-workspace-workspace');
      mkdirSync(slugDir, { recursive: true });
      const line =
        contextTokens === null
          ? '{"type":"user","message":{"role":"user","content":"no assistant turn yet"}}'
          : JSON.stringify({
              type: 'assistant',
              isSidechain: false,
              message: {
                model: 'claude-opus-5-5',
                usage: { input_tokens: 0, cache_read_input_tokens: contextTokens, cache_creation_input_tokens: 0, output_tokens: 1 },
              },
            });
      writeFileSync(join(slugDir, `${sessionId}.jsonl`), `${line}\n`);
    }

    function resumeOrColdClaude(): string {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b1527-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
          '  echo "RESUMED"',
          '  exit 0',
          'fi',
          'echo COLD_STARTED',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      return claudeStub;
    }

    function runTokenGuard(contextTokens: number | null, runConfig: Record<string, unknown>): string {
      const scriptDir = mkdtempSync(join(tmpdir(), 'b1527-same-'));
      const homeDir = join(scriptDir, 'home');
      mkdirSync(homeDir, { recursive: true });
      writeTokenSession(homeDir, 'fake-id', contextTokens);
      const scriptFile = join(scriptDir, 'harness.sh');
      writeFileSync(
        scriptFile,
        ['#!/usr/bin/env bash', 'set -euo pipefail', 'exec 2>&1', `PLUGIN_DIR="${REAL_PLUGIN_DIR}"`, 'PROMPT="do it"', extractResumeBlock(), ''].join('\n'),
        { mode: 0o700 },
      );
      return execFileSync('bash', [scriptFile], {
        env: {
          HARMONY_RUN_CONFIG_JSON: Buffer.from(JSON.stringify(runConfig)).toString('base64'),
          HOME: homeDir,
          PATH: `${resumeOrColdClaude()}:${process.env.PATH}`,
        },
      }).toString();
    }

    it('B-1527: starts fresh when the session\'s context is above the default token ceiling', () => {
      const out = runTokenGuard(480_000, { session_resume: { enabled: true } });
      expect(out).toContain('B-1527 resume-guard (same-conduction): prior session 480000 tokens, ceiling 400000 (default)');
      expect(out).toContain('over the resume context ceiling (skip 480000 400000 default)');
      expect(out).toContain('COLD_STARTED');
      expect(out).not.toContain('RESUMED');
      // no ticket for this leg (no TICKET, no harmony-conduct prompt): the note is skipped, said once
      expect(out).toContain('no ticket is known for this leg');
    });

    it('B-1527: resumes when the session\'s context is below the ceiling', () => {
      const out = runTokenGuard(120_000, { session_resume: { enabled: true } });
      expect(out).toContain('120000 tokens, ceiling 400000 (default)');
      expect(out).toContain('RESUMED');
    });

    it('B-1527: resumes when the session cannot be measured', () => {
      const out = runTokenGuard(null, { session_resume: { enabled: true } });
      expect(out).toContain('unmeasured (no-qualifying-record)');
      expect(out).toContain('RESUMED');
    });

    it('B-1527: honours a run override of the ceiling', () => {
      const out = runTokenGuard(120_000, { session_resume: { enabled: true, max_context_tokens: 100_000 } });
      expect(out).toContain('ceiling 100000 (run-override)');
      expect(out).toContain('COLD_STARTED');
      expect(out).not.toContain('RESUMED');
    });
  });

  describe('EXECUTED SESSION_RESUME_ENABLED jq parse-failure signal (B-718 reopen fix, item 3)', () => {
    function malformedRunConfigEnv(): NodeJS.ProcessEnv {
      return { HARMONY_RUN_CONFIG_JSON: Buffer.from('not valid json').toString('base64') };
    }

    function runConfigEnv(payload: Record<string, unknown>): NodeJS.ProcessEnv {
      return { HARMONY_RUN_CONFIG_JSON: Buffer.from(JSON.stringify(payload)).toString('base64') };
    }

    /** Same as runResumeBlock, but merges stderr into stdout (`exec 2>&1`) so a WARNING logged on
     *  an otherwise-successful (exit 0) run is still observable — runResumeBlock only captures
     *  stderr on the execFileSync error path, which a clean cold-start exit never takes. */
    function runResumeBlockCombined(env: NodeJS.ProcessEnv, fakeClaudeDir: string, homeDir: string): string {
      const block = extractResumeBlock();
      const scriptDir = mkdtempSync(join(tmpdir(), 'b718-provision-resume-combined-'));
      const scriptFile = join(scriptDir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'exec 2>&1',
          `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`,
          'PROMPT="do it"',
          block,
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      return execFileSync('bash', [scriptFile], {
        env: { ...env, HOME: homeDir, PATH: `${fakeClaudeDir}:${process.env.PATH}` },
      }).toString();
    }

    it('malformed run_config JSON logs a WARNING to stderr and defaults SESSION_RESUME_ENABLED to disabled (cold start, best-effort — never blocks the script)', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\n\' "$@" | grep -q -- --resume; then',
          '  echo "RESUMED_UNEXPECTEDLY"',
          '  exit 0',
          'fi',
          'echo COLD_STARTED',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
      writeSession(dir, 'fake-id'); // a session DOES exist — proves the parse failure, not a missing session, drove the cold start
      const combined = runResumeBlockCombined(malformedRunConfigEnv(), claudeStub, dir);
      expect(combined).toContain('provision.sh: WARNING');
      expect(combined).toContain('session_resume.enabled');
      expect(combined).toContain('COLD_STARTED');
      expect(combined).not.toContain('RESUMED_UNEXPECTEDLY');
    });

    it('valid {"session_resume":{"enabled":true}} still resolves to resume being attempted, with NO warning logged', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\n\' "$@" | grep -q -- --resume; then',
          '  echo "RESUME_SUCCEEDED"',
          '  exit 0',
          'fi',
          'echo COLD_STARTED',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
      writeSession(dir, 'fake-id');
      const combined = runResumeBlockCombined(runConfigEnv({ session_resume: { enabled: true } }), claudeStub, dir);
      expect(combined).toContain('RESUME_SUCCEEDED');
      expect(combined).not.toContain('WARNING');
    });

    it('valid JSON with session_resume.enabled absent/false resolves to disabled (cold start), with NO warning logged', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b718-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\n\' "$@" | grep -q -- --resume; then',
          '  echo "RESUMED_UNEXPECTEDLY"',
          '  exit 0',
          'fi',
          'echo COLD_STARTED',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b718-home-'));
      writeSession(dir, 'fake-id');
      // Absent case: {} carries no session_resume key at all.
      const absent = runResumeBlockCombined(runConfigEnv({}), claudeStub, dir);
      expect(absent).toContain('COLD_STARTED');
      expect(absent).not.toContain('RESUMED_UNEXPECTEDLY');
      expect(absent).not.toContain('WARNING');

      // Explicit-false case.
      const explicitFalse = runResumeBlockCombined(
        runConfigEnv({ session_resume: { enabled: false } }),
        claudeStub,
        dir,
      );
      expect(explicitFalse).toContain('COLD_STARTED');
      expect(explicitFalse).not.toContain('RESUMED_UNEXPECTEDLY');
      expect(explicitFalse).not.toContain('WARNING');
    });
  });

  // B-895: entrypoint.sh's cross-conduction resume discovery (cloud profile) and
  // scripts/resume-discovery.mjs's cross-conduction discovery (local-docker profile) both inject a
  // bare `--resume <id>` into CLAUDE_HEADLESS_FLAGS upstream of this script, before this ticket with
  // NO guard at all -- a failed attach there killed the whole leg. This proves the extracted id now
  // rides the SAME captured-exit-code cold-start-fallback and the SAME log line as a same-conduction
  // resume.
  describe('B-895: externally-injected --resume (as if entrypoint.sh already injected one) gets the SAME guard', () => {
    it('falls back to a cold start and logs the SAME B-718 failure line when an externally-injected --resume fails to attach', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b895-fake-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
          '  echo "some external-resume attach failure" >&2',
          '  exit 5',
          'fi',
          'echo "COLD_STARTED args=$*"',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b895-home-'));
      // No same-conduction session anywhere under $HOME/.claude/projects -- the only resume
      // candidate here is the externally-injected id below.

      const block = extractResumeBlock();
      const scriptFile = join(dir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'exec 2>&1',
          `PLUGIN_DIR="${AGENT_ONLY_PLUGIN_DIR}"`,
          'PROMPT="do it"',
          block,
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      const combined = execFileSync('bash', [scriptFile], {
        env: {
          HOME: dir,
          PATH: `${claudeStub}:${process.env.PATH}`,
          // Deliberately NO HARMONY_RUN_CONFIG_JSON at all -- proves this guard applies regardless
          // of THIS script's own session_resume.enabled gate, since the upstream injector (an
          // earlier stage) already vetted it before ever setting this flag.
          CLAUDE_HEADLESS_FLAGS: '--resume ext-sess-id',
        },
      }).toString();

      expect(combined).toContain('B-718: attempting to resume prior session ext-sess-id');
      expect(combined).toContain('some external-resume attach failure');
      expect(combined).toContain(
        'B-718: --resume ext-sess-id failed to attach (exit 5; see stderr above) — falling back to a COLD start.',
      );
      const coldStartedLine = combined.split('\n').find((l) => l.startsWith('COLD_STARTED'));
      expect(coldStartedLine).toBeDefined();
      // The stripped --resume pair never reaches the cold-start invocation's own args a second time.
      expect(coldStartedLine).not.toContain('--resume');
    });

    it('same-conduction session wins over an externally-injected id when both are present', () => {
      const claudeStub = mkdtempSync(join(tmpdir(), 'b895-fake-claude-tiebreak-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        [
          '#!/usr/bin/env bash',
          'if printf \'%s\\n\' "$@" | grep -q -- --resume; then',
          '  RESUME_ARG="$(printf \'%s\\n\' "$@" | grep -A1 -- --resume | tail -1)"',
          '  echo "RESUMED_WITH=$RESUME_ARG"',
          '  exit 0',
          'fi',
          'echo COLD_STARTED',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dir = mkdtempSync(join(tmpdir(), 'b895-home-tiebreak-'));
      writeSession(dir, 'same-conduction-id');
      const result = runResumeBlock(
        { ...enabledRunConfigEnv(), CLAUDE_HEADLESS_FLAGS: '--resume ext-sess-id' },
        { fakeClaudeDir: claudeStub, homeDir: dir },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('RESUMED_WITH=same-conduction-id');
      expect(result.stdout).not.toContain('ext-sess-id');
    });
  });

  // B-1534: the prompt each invocation sends (full skill or a short continuation) and its log line,
  // driven through the REAL extracted block with the REAL compiled chooser (REAL_PLUGIN_DIR's dist).
  describe('B-1534: prompt choice + log line (EXECUTED)', () => {
    const CONDUCT_PROMPT = '/harmony-plugin:harmony-conduct B-9999 --one-shot';
    const NO_SKILL_SENTENCE =
      'Do not invoke the harmony-conduct skill again through the Skill tool: its instructions are already loaded.';
    const INJECTION_LINE = JSON.stringify({
      type: 'user',
      isMeta: true,
      message: { content: [{ type: 'text', text: 'Base directory for this skill: /p/skills/harmony-conduct\n\nbody' }] },
    });
    const COMPACT_LINE = JSON.stringify({ type: 'system', subtype: 'compact_boundary' });
    const SLUG = '-workspace-workspace';

    /** A claude stub: logs each invocation's argv (NUL-separated) to $B1534_LOG/argv.<n>; a resume
     *  appends an injection record to the resumed transcript only when sent the full prompt; a cold
     *  start creates `new-sid.jsonl` holding one injection. Prints a JSON result naming the session. */
    function stubClaude(): string {
      const d = mkdtempSync(join(tmpdir(), 'b1534-fake-claude-'));
      writeFileSync(
        join(d, 'claude'),
        [
          '#!/usr/bin/env bash',
          'n=$(ls "$B1534_LOG" | wc -l | tr -d " ")',
          'printf "%s\\0" "$@" > "$B1534_LOG/argv.$n"',
          'resume=""; prev=""',
          'for a in "$@"; do if [ "$prev" = --resume ]; then resume="$a"; fi; prev="$a"; done',
          'full=0; for a in "$@"; do case "$a" in /harmony-plugin:harmony-conduct*) full=1 ;; esac; done',
          'if [ -n "$resume" ]; then',
          '  if [ "${B1534_FAIL_RESUME:-0}" = 1 ]; then echo "No conversation found with session ID: $resume" >&2; exit 1; fi',
          `  f="$HOME/.claude/projects/${SLUG}/$resume.jsonl"`,
          `  if [ "$full" = 1 ]; then printf '%s\\n' '${INJECTION_LINE}' >> "$f"; fi`,
          '  echo "{\\"type\\":\\"result\\",\\"result\\":\\"RESUMED\\",\\"session_id\\":\\"$resume\\"}"',
          'else',
          `  mkdir -p "$HOME/.claude/projects/${SLUG}"`,
          `  printf '%s\\n' '${INJECTION_LINE}' > "$HOME/.claude/projects/${SLUG}/new-sid.jsonl"`,
          '  echo "{\\"type\\":\\"result\\",\\"result\\":\\"COLD\\",\\"session_id\\":\\"new-sid\\"}"',
          'fi',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      return d;
    }

    /** A plugin dir whose harmony.js forwards to the real CLI, except `session prompt-choice`,
     *  which prints garbage and exits 1. */
    function brokenChooserPluginDir(): string {
      const dir = mkdtempSync(join(tmpdir(), 'b1534-broken-chooser-'));
      const realCli = fileURLToPath(new URL('../../dist/bin/harmony.js', import.meta.url));
      mkdirSync(join(dir, 'dist', 'bin'), { recursive: true });
      writeFileSync(
        join(dir, 'dist', 'bin', 'harmony.js'),
        [
          'const argv = process.argv.slice(2);',
          "if (argv[0] === 'session' && argv[1] === 'prompt-choice') { process.stdout.write('not json {'); process.exit(1); }",
          "const r = require('node:child_process').spawnSync(process.execPath, [" +
            JSON.stringify(realCli) +
            ", ...argv], { stdio: 'inherit' });",
          'process.exit(r.status ?? 1);',
          '',
        ].join('\n'),
      );
      return dir;
    }

    function sessionFile(home: string, id: string): string {
      return join(home, '.claude', 'projects', SLUG, `${id}.jsonl`);
    }
    function markerFile(home: string, id: string): string {
      return join(home, '.claude', 'projects', SLUG, `${id}.harmony-injection.json`);
    }

    /** A prior session 'fake-id' with a marker written by the REAL record-injection, then the
     *  injection record (and optional extra lines), then the marker patched by `patch`. */
    function priorSession(home: string, extra: string[] = [], patch: Record<string, unknown> = {}, withMarker = true): void {
      const f = sessionFile(home, 'fake-id');
      mkdirSync(join(home, '.claude', 'projects', SLUG), { recursive: true });
      writeFileSync(f, '{"type":"user","message":{"role":"user","content":"earlier"}}\n');
      if (withMarker) {
        execFileSync(process.execPath, [
          join(REAL_PLUGIN_DIR, 'dist', 'bin', 'harmony.js'),
          'session', 'record-injection', '--prompt', CONDUCT_PROMPT, '--plugin-dir', REAL_PLUGIN_DIR,
          '--session-file', f, '--offset', String(readFileSync(f).length),
        ]);
        const m = JSON.parse(readFileSync(markerFile(home, 'fake-id'), 'utf8'));
        writeFileSync(markerFile(home, 'fake-id'), JSON.stringify({ ...m, ...patch }));
      }
      writeFileSync(f, readFileSync(f, 'utf8') + [INJECTION_LINE, ...extra].join('\n') + '\n');
    }

    function run(opts: {
      home: string;
      resume?: boolean;
      failResume?: boolean;
      pluginDir?: string;
    }): { status: number | null; stdout: string; stderr: string; argvs: string[][] } {
      const scriptDir = mkdtempSync(join(tmpdir(), 'b1534-provision-'));
      const log = join(scriptDir, 'log');
      mkdirSync(log);
      const scriptFile = join(scriptDir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          `PLUGIN_DIR="${opts.pluginDir ?? REAL_PLUGIN_DIR}"`,
          `PROMPT="${CONDUCT_PROMPT}"`,
          extractResumeBlock(),
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      const r = spawnSync('bash', [scriptFile], {
        env: {
          ...(opts.resume ? enabledRunConfigEnv() : {}),
          HOME: opts.home,
          B1534_LOG: log,
          B1534_FAIL_RESUME: opts.failResume ? '1' : '0',
          PATH: `${stubClaude()}:${process.env.PATH}`,
        },
      });
      const files = readdirSync(log).sort();
      const argvs = files.map((name) => readFileSync(join(log, name), 'utf8').split('\0').slice(0, -1));
      return { status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString(), argvs };
    }

    function home(): string {
      const d = mkdtempSync(join(tmpdir(), 'b1534-home-'));
      return d;
    }

    it('(a) cold start: full prompt, reason new-session, and the marker is written for the new session', () => {
      const h = home();
      const r = run({ home: h });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain('B-1534: prompt=full reason=new-session invocation=cold session=new');
      expect(r.argvs).toHaveLength(1);
      expect(r.argvs[0]).toContain(CONDUCT_PROMPT);
      const m = JSON.parse(readFileSync(markerFile(h, 'new-sid'), 'utf8'));
      expect(m).toMatchObject({ v: 1, args: 'B-9999 --one-shot', plugin_dir: REAL_PLUGIN_DIR, transcript_offset: 0 });
    });

    it('(b) resume of a session holding the current injection: continuation prompt', () => {
      const h = home();
      priorSession(h);
      const before = readFileSync(markerFile(h, 'fake-id'), 'utf8');
      const r = run({ home: h, resume: true });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(
        'B-1534: prompt=continuation reason=resumed-session-holds-current-instructions invocation=resume session=fake-id',
      );
      expect(r.argvs).toHaveLength(1);
      expect(r.argvs[0]).toContain('--resume');
      expect(r.argvs[0]).not.toContain(CONDUCT_PROMPT);
      const sent = r.argvs[0].find((a) => a.startsWith('Continue /harmony-plugin:harmony-conduct'));
      expect(sent).toBeDefined();
      expect(sent).toContain('ARGUMENTS: B-9999 --one-shot.');
      expect(sent).toContain(NO_SKILL_SENTENCE);
      // a continuation writes no new marker
      expect(readFileSync(markerFile(h, 'fake-id'), 'utf8')).toBe(before);
    });

    it('(c) compaction after the injection: full, compacted-since-injection; a fresh marker is recorded', () => {
      const h = home();
      priorSession(h, [COMPACT_LINE]);
      const sizeBefore = readFileSync(sessionFile(h, 'fake-id')).length;
      const r = run({ home: h, resume: true });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain('B-1534: prompt=full reason=compacted-since-injection invocation=resume session=fake-id');
      expect(r.argvs[0]).toContain(CONDUCT_PROMPT);
      expect(JSON.parse(readFileSync(markerFile(h, 'fake-id'), 'utf8')).transcript_offset).toBe(sizeBefore);
    });

    it('(d) marker from another plugin version: full, plugin-version-changed', () => {
      const h = home();
      priorSession(h, [], { plugin_version: '0.0.1-other' });
      const r = run({ home: h, resume: true });
      expect(r.stderr).toContain('B-1534: prompt=full reason=plugin-version-changed invocation=resume');
      expect(r.argvs[0]).toContain(CONDUCT_PROMPT);
    });

    it('(e) marker from other skill text: full, skill-text-changed', () => {
      const h = home();
      priorSession(h, [], { skill_sha256: '0'.repeat(64) });
      const r = run({ home: h, resume: true });
      expect(r.stderr).toContain('B-1534: prompt=full reason=skill-text-changed invocation=resume');
      expect(r.argvs[0]).toContain(CONDUCT_PROMPT);
    });

    it('(f) marker for other arguments: full, arguments-changed', () => {
      const h = home();
      priorSession(h, [], { args: 'B-9999' });
      const r = run({ home: h, resume: true });
      expect(r.stderr).toContain('B-1534: prompt=full reason=arguments-changed invocation=resume');
      expect(r.argvs[0]).toContain(CONDUCT_PROMPT);
    });

    it('(g) no marker: full, no-marker', () => {
      const h = home();
      priorSession(h, [], {}, false);
      const r = run({ home: h, resume: true });
      expect(r.stderr).toContain('B-1534: prompt=full reason=no-marker invocation=resume session=fake-id');
      expect(r.argvs[0]).toContain(CONDUCT_PROMPT);
    });

    it('(h) prompt-choice failing (garbage, exit 1): full, chooser-failed, and the leg still runs', () => {
      const h = home();
      priorSession(h);
      const r = run({ home: h, resume: true, pluginDir: brokenChooserPluginDir() });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain('B-1534: prompt=full reason=chooser-failed invocation=resume session=fake-id');
      expect(r.argvs).toHaveLength(1);
      expect(r.argvs[0]).toContain(CONDUCT_PROMPT);
      expect(r.stdout).toContain('RESUMED');
    });

    it('(i) marker write failing: one stderr line, exit code unchanged', () => {
      const h = home();
      // a directory where the new session's marker file would be renamed to
      mkdirSync(markerFile(h, 'new-sid'), { recursive: true });
      const r = run({ home: h });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('COLD');
      const lines = r.stderr.split('\n').filter((l) => l.startsWith('B-1534: could not write the injection marker ('));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/; the next resume re-sends the full skill\.$/);
    });

    it('(i) no session id in the output: one stderr line, exit code unchanged', () => {
      const h = home();
      const stub = mkdtempSync(join(tmpdir(), 'b1534-nosid-'));
      writeFileSync(join(stub, 'claude'), '#!/usr/bin/env bash\necho plain-output\nexit 0\n', { mode: 0o755 });
      const scriptDir = mkdtempSync(join(tmpdir(), 'b1534-provision-nosid-'));
      const scriptFile = join(scriptDir, 'harness.sh');
      writeFileSync(
        scriptFile,
        ['#!/usr/bin/env bash', 'set -euo pipefail', `PLUGIN_DIR="${REAL_PLUGIN_DIR}"`, `PROMPT="${CONDUCT_PROMPT}"`, extractResumeBlock(), ''].join('\n'),
        { mode: 0o700 },
      );
      const r = spawnSync('bash', [scriptFile], { env: { HOME: h, PATH: `${stub}:${process.env.PATH}` } });
      expect(r.status).toBe(0);
      expect(r.stderr.toString()).toContain("B-1534: no session id in this invocation's output; no injection marker written.");
    });

    it('(j) cold fallback after a failed resume attach: full, reason cold-fallback', () => {
      const h = home();
      priorSession(h);
      const r = run({ home: h, resume: true, failResume: true });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain('B-1534: prompt=continuation reason=resumed-session-holds-current-instructions invocation=resume');
      expect(r.stderr).toContain('B-1534: prompt=full reason=cold-fallback invocation=cold-fallback session=new');
      expect(r.argvs).toHaveLength(2);
      expect(r.argvs[1]).not.toContain('--resume');
      expect(r.argvs[1]).toContain(CONDUCT_PROMPT);
      expect(existsSync(markerFile(h, 'new-sid'))).toBe(true);
    });
  });
});

/** B-1076: the local-docker profile with its launch set to the FROZEN pre-B-1076 inline template —
 *  the static contracts below pin that text, and src/daemon/local-docker-launch.test.ts executes it
 *  beside container/docker-worker-launch.sh to prove the wrapper launches identically. */
function legacyLocalDockerProfile(): Record<string, unknown> & { launch: string } {
  const live = JSON.parse(readFileSync(profilePath, 'utf8')) as Record<string, unknown>;
  return { ...live, launch: LEGACY_LOCAL_DOCKER_LAUNCH };
}

describe('daemon-profile.example.json ↔ provision.sh mode contract', () => {
  it('the launch template passes a REAL provision.sh mode as the first arg after the image name', () => {
    const profile = legacyLocalDockerProfile() as { launch: string };
    const script = readFileSync(provisionPath, 'utf8');

    const modes = provisionModes(script);
    // Guard the guard: an empty parsed set means the extraction regex drifted off provision.sh's
    // shape — that must fail loudly, not vacuously pass.
    expect(modes.length).toBeGreaterThan(0);
    expect(modes).toContain('headless'); // the daemon's one-shot workers are headless by design

    const modeToken = modeTokenAfterImage(profile.launch);
    expect(modes).toContain(modeToken);
  });

  // B-929: the same contract, but through renderTemplate — the raw-text assertion above cannot see
  // a substitution bug (an unknown placeholder throws; a missing default renders empty and shifts
  // every following word). This renders the REAL template with the REAL renderer and asserts the
  // schema default lands and the mode token still follows the image.
  it('renders {worker_image} to the schema default and STILL puts a real provision.sh mode right after it', () => {
    const profile = legacyLocalDockerProfile() as { launch: string };
    const script = readFileSync(provisionPath, 'utf8');
    const modes = provisionModes(script);
    expect(modes.length).toBeGreaterThan(0);

    // No worker_image supplied — exactly the shape a deployment with no ~/.harmony/deployment.json
    // produces (src/daemon/scheduler.ts's templateVars defaults it there).
    const rendered = renderTemplate(profile.launch, {
      conduction_id: 'c-1',
      ticket: 'B-929',
      run_config_json: 'e30=',
      model: 'claude-sonnet-5',
      worker_image: WORKER_IMAGE_DEFAULT,
    });

    expect(rendered).toContain(WORKER_IMAGE_DEFAULT_LITERAL);
    expect(rendered).not.toContain('{worker_image}');
    expect(modes).toContain(modeTokenAfter(rendered, WORKER_IMAGE_DEFAULT_LITERAL));
  });

  it('substitutes a deployment-configured override image in place of the default, mode token still intact', () => {
    const profile = legacyLocalDockerProfile() as { launch: string };
    const modes = provisionModes(readFileSync(provisionPath, 'utf8'));
    const override = 'us-central1-docker.pkg.dev/acme/workers/acme-build-env:v3';
    const rendered = renderTemplate(profile.launch, {
      conduction_id: 'c-1',
      ticket: 'B-929',
      run_config_json: 'e30=',
      model: 'claude-sonnet-5',
      worker_image: override,
    });
    expect(rendered).toContain(override);
    expect(rendered).not.toContain(WORKER_IMAGE_DEFAULT_LITERAL);
    expect(modes).toContain(modeTokenAfter(rendered, override));
  });

  // B-929: the WORKER_IMAGE_DEFAULT constant is the single source of the default — pin the test's
  // own literal to it so a future change to the schema default cannot leave this file asserting a
  // value that no longer exists.
  it('the schema default IS the literal this file asserts against', () => {
    expect(WORKER_IMAGE_DEFAULT).toBe(WORKER_IMAGE_DEFAULT_LITERAL);
  });
});

// B-724 transcript-persistence contract: the worker's Claude session logs must survive the
// container's --rm. The launch template therefore bind-mounts per-conduction host dirs over the
// worker's ~/.claude/projects and ~/.claude/logs — and must `mkdir -p` those host dirs BEFORE
// `docker run`, because Docker auto-creates missing bind sources root-owned, which the uid-1001
// worker cannot write (probe-proven at the B-724 design gate).

/** The `-v host:container` mappings of the docker run command line. */
function volumeMappings(launch: string): Array<{ host: string; container: string }> {
  const words = launch.split(/\s+/);
  const mappings: Array<{ host: string; container: string }> = [];
  for (let i = 0; i < words.length - 1; i++) {
    if (words[i] === '-v' || words[i] === '--volume') {
      const [host, container] = words[i + 1].split(':');
      mappings.push({ host, container });
    }
  }
  return mappings;
}

describe('daemon-profile.example.json transcript-mount contract (B-724)', () => {
  const profile = legacyLocalDockerProfile() as { launch: string };
  const mounts = volumeMappings(profile.launch);
  // B-846: the run-config.json mount is a FILE, written by mint-installation-token.mjs itself
  // (never mkdir'd — you cannot `mkdir -p` a file path). Its parent dir needs no dedicated
  // mkdir either: it is the SAME {ticket}/{conduction_id} directory the existing mkdir -p already
  // creates as a side effect of creating the sibling projects/ and logs/ subdirs. So this describe
  // block's directory-shaped assertions below deliberately exclude it — see the dedicated
  // run-config bind-mount describe block further down for its own contract.
  const directoryMounts = mounts.filter((m) => !m.container.endsWith('run-config.json'));

  it('bind-mounts both Claude session-log locations (projects + logs)', () => {
    const targets = mounts.map((m) => m.container);
    expect(targets).toContain('/home/worker/.claude/projects');
    expect(targets).toContain('/home/worker/.claude/logs');
  });

  it('namespaces every transcript mount host-side by {ticket} AND {conduction_id}', () => {
    for (const m of mounts) {
      expect(m.host).toContain('{ticket}');
      expect(m.host).toContain('{conduction_id}');
    }
  });

  it('pre-creates every mounted DIRECTORY host dir (mkdir -p …) BEFORE docker run', () => {
    const dockerRunAt = profile.launch.indexOf('docker run');
    expect(dockerRunAt).toBeGreaterThan(0);
    const preamble = profile.launch.slice(0, dockerRunAt);
    expect(preamble).toMatch(/^mkdir -p /);
    for (const m of directoryMounts) {
      expect(preamble).toContain(m.host);
    }
  });
});

// B-846: run-config seam — the local-docker profile mounts a real host FILE (mode-0600, written by
// mint-installation-token.mjs, never argv/shell-interpolated) into the container read-only.

describe('daemon-profile.example.json run-config bind-mount contract (B-846)', () => {
  const profile = legacyLocalDockerProfile() as { launch: string };
  const mounts = volumeMappings(profile.launch);
  const runConfigMount = mounts.find((m) => m.container.startsWith('/home/worker/.claude/run-config.json'));

  it('bind-mounts run-config.json into the container read-only', () => {
    expect(runConfigMount).toBeDefined();
    // volumeMappings() splits the `-v host:container` word on ':' and destructures only the first
    // two segments — the trailing `:ro` mode flag is a THIRD segment, so assert it directly off the
    // raw launch string instead.
    expect(profile.launch).toContain(
      `-v ${runConfigMount!.host}:/home/worker/.claude/run-config.json:ro`,
    );
  });

  it('namespaces the run-config mount host-side by {ticket} AND {conduction_id}, same as the transcript mounts', () => {
    expect(runConfigMount!.host).toContain('{ticket}');
    expect(runConfigMount!.host).toContain('{conduction_id}');
  });

  it("the mount source is EXACTLY runConfigFilePathFor(--out) — a sibling 'run-config.json' next to the minted run.env, in the SAME per-conduction directory the existing mkdir -p already creates", () => {
    expect(runConfigMount!.host).toBe(
      '$HOME/.harmony-conductions/{ticket}/{conduction_id}/run-config.json',
    );
  });

  it('passes --conduction-id, --run-config, and --run-config-path to the mint invocation, BEFORE docker run', () => {
    const dockerRunAt = profile.launch.indexOf('docker run');
    expect(dockerRunAt).toBeGreaterThan(0);
    const preamble = profile.launch.slice(0, dockerRunAt);
    expect(preamble).toContain('--conduction-id {conduction_id}');
    // B-718: the mint invocation's --run-config value is now the {run_config_json} placeholder
    // (rendered per-conduction from the row's own run_config — see src/daemon/config.ts's
    // renderTemplate / src/daemon/scheduler.ts's templateVars), replacing the B-846 hardcoded '{}'.
    expect(preamble).toContain("--run-config '{run_config_json}'");
    expect(preamble).toContain('--run-config-path /home/worker/.claude/run-config.json');
  });
});

// B-718: same-conduction resume is free (both profiles already mount/symlink the SAME
// {ticket}/{conduction_id}/projects dir for every leg — see container/provision.sh). Cross-
// conduction (after a park + re-conduct) needs a HOST-side pre-launch discovery step for the local
// docker profile specifically, since `docker run` only ever bind-mounts THIS conduction's own
// directories — see scripts/resume-discovery.mjs's own header for the full rationale.
describe('daemon-profile.example.json resume-discovery wiring (B-718)', () => {
  const profile = legacyLocalDockerProfile() as { launch: string };

  it('runs resume-discovery.mjs AFTER the mint step and BEFORE docker run', () => {
    const mintAt = profile.launch.indexOf('mint-installation-token.mjs');
    const discoveryAt = profile.launch.indexOf('resume-discovery.mjs');
    const dockerRunAt = profile.launch.indexOf('docker run');
    expect(mintAt).toBeGreaterThan(0);
    expect(discoveryAt).toBeGreaterThan(mintAt);
    expect(dockerRunAt).toBeGreaterThan(discoveryAt);
  });

  it('passes the conduction-scoped run-config file and the SAME run.env the mint step + docker run both use', () => {
    const discoveryAt = profile.launch.indexOf('resume-discovery.mjs');
    const dockerRunAt = profile.launch.indexOf('docker run');
    const invocation = profile.launch.slice(discoveryAt, dockerRunAt);
    expect(invocation).toContain('--conductions-root $HOME/.harmony-conductions');
    expect(invocation).toContain('--ticket {ticket}');
    expect(invocation).toContain('--conduction-id {conduction_id}');
    expect(invocation).toContain(
      '--run-config-file $HOME/.harmony-conductions/{ticket}/{conduction_id}/run-config.json',
    );
    expect(invocation).toContain(
      '--env-file $HOME/.harmony-conductions/{ticket}/{conduction_id}/run.env',
    );
  });
});

// B-724 reopen (verify-found): Docker creates mount-point PARENTS root-owned inside the
// container, so mounting under ~/.claude breaks any non-mounted sibling writer — the B-719
// declared-agent install (mkdir ~/.claude/agents) died with Permission denied on a live daemon
// leg. The image must therefore pre-create every container-side mount target (and the agents
// dir) worker-owned, so mounts land on pre-existing dirs and the parent stays writable.

const dockerfilePath = fileURLToPath(new URL('../../container/Dockerfile', import.meta.url));

describe('daemon-profile.example.json ↔ Dockerfile mount-parent ownership contract (B-724)', () => {
  const profile = legacyLocalDockerProfile() as { launch: string };
  const dockerfile = readFileSync(dockerfilePath, 'utf8');
  const mounts = volumeMappings(profile.launch);
  // B-846: run-config.json is a FILE mounted directly under /home/worker/.claude, which the
  // Dockerfile already `mkdir -p`s and `chown -R worker:worker`s as a whole (see the test right
  // below) — the B-724 mount-parent-ownership problem this describe block guards against is about a
  // mount's PARENT directory being created root-owned, not about the mount TARGET itself needing its
  // own pre-created dir entry. A file bind-mounted straight into an already-owned, already-existing
  // directory needs no Dockerfile change, so this assertion is scoped to the DIRECTORY mount targets
  // only — the run-config.json file mount has its own dedicated contract test further below.
  const directoryMountTargets = mounts
    .map((m) => m.container)
    .filter((c) => c !== '/home/worker/.claude/run-config.json');

  it('the Dockerfile pre-creates every container-side DIRECTORY mount target of the launch template', () => {
    expect(directoryMountTargets.length).toBeGreaterThan(0); // guard the guard — parse drift check
    for (const target of directoryMountTargets) {
      expect(dockerfile).toContain(target);
    }
  });

  it('the Dockerfile pre-creates the declared-agent install dir and chowns ~/.claude to worker', () => {
    expect(dockerfile).toContain('/home/worker/.claude/agents');
    expect(dockerfile).toMatch(/chown -R worker:worker \/home\/worker\/\.claude/);
  });

  it('B-846: the run-config.json FILE mount target needs no dedicated Dockerfile entry — its parent (/home/worker/.claude) is already pre-created + chowned worker-owned above', () => {
    const runConfigTarget = mounts.map((m) => m.container).find((c) => c === '/home/worker/.claude/run-config.json');
    expect(runConfigTarget).toBeDefined();
    expect(dockerfile).not.toContain(runConfigTarget as string);
    // The property that actually matters: the mount's PARENT dir is pre-created + worker-owned.
    expect(dockerfile).toMatch(/mkdir -p .*\/home\/worker\/\.claude/);
    expect(dockerfile).toMatch(/chown -R worker:worker \/home\/worker\/\.claude/);
  });
});

// B-1076: the Codex mounts follow the same rule. The docker-host launcher bind-mounts a per-conduction
// ~/.codex/sessions DIRECTORY and the login-cache FILE (read-only, to a copy-in source dir); Docker
// would create each mount parent root-owned, so the agent-codex stage pre-creates both worker-owned.
describe('docker-host launcher ↔ Dockerfile agent-codex mount-parent ownership contract (B-1076)', () => {
  const launcher = readFileSync(fileURLToPath(new URL('../../container/docker-host-worker-launch.sh', import.meta.url)), 'utf8');
  const dockerfile = readFileSync(dockerfilePath, 'utf8');
  const codexStage = dockerfile.slice(dockerfile.indexOf('AS agent-codex'));
  const mountLine = launcher.split('\n').find((l) => l.includes('CODEX_MOUNTS="-v')) ?? '';
  const sessionsTarget = /:(\/home\/worker\/\.codex\/sessions)/.exec(mountLine)?.[1];
  const authTarget = /^CODEX_AUTH_CONTAINER_PATH="([^"]+)"/m.exec(launcher)?.[1];

  it('finds both Codex mount targets in the launcher (guard the guard)', () => {
    expect(sessionsTarget).toBe('/home/worker/.codex/sessions');
    expect(authTarget).toBe('/home/worker/.codex-auth-src/auth.json');
  });

  it('the agent-codex stage pre-creates the sessions dir and the login-cache parent, and chowns both to worker', () => {
    expect(codexStage).toContain(sessionsTarget as string);
    expect(codexStage).toContain((authTarget as string).replace(/\/auth\.json$/, ''));
    expect(codexStage).toMatch(/chown -R worker:worker \/home\/worker\/\.codex \/home\/worker\/\.codex-auth-src/);
  });

  it('the login-cache FILE needs no Dockerfile entry of its own, and is mounted read-only', () => {
    expect(dockerfile).not.toContain(authTarget as string);
    expect(mountLine).toContain('$CODEX_AUTH_CONTAINER_PATH:ro');
  });
});

// B-732 bot-identity credential contract: daemon workers must author PRs as the harmony-daemon
// App, not as the founder. That hinges entirely on WHICH token reaches the container, so the
// launch template must mint a fresh installation token into a PER-RUN env-file and hand THAT to
// docker — never the static founder-PAT file. The reap template must then delete it, so a minted
// credential does not outlive the worker it was minted for.

const mintScriptPath = fileURLToPath(
  new URL('../../scripts/mint-installation-token.mjs', import.meta.url),
);

/** B-761 reopen fix: the local-docker reap template now dispatches to this dedicated wrapper
 *  script rather than an inline `docker rm -f ...; rm -f ...` (the old `;`-joined inline template
 *  always exited 0, discarding docker's own "container not found" signal — see the script's own
 *  header). Declared here (rather than down by its own describe block) so the credential-contract
 *  test below can also reference it. */
const dockerReapScriptPath = fileURLToPath(
  new URL('../../container/docker-worker-reap.sh', import.meta.url),
);

/** The value of the launch template's `--env-file` flag. */
function envFileArg(launch: string): string | undefined {
  const words = launch.split(/\s+/);
  const at = words.indexOf('--env-file');
  return at >= 0 ? words[at + 1] : undefined;
}

describe('daemon-profile.example.json bot-identity credential contract (B-732)', () => {
  const profile = legacyLocalDockerProfile() as {
    launch: string;
    reap: string;
  };

  it('mints the installation token BEFORE docker run', () => {
    const dockerRunAt = profile.launch.indexOf('docker run');
    expect(dockerRunAt).toBeGreaterThan(0);
    expect(profile.launch.slice(0, dockerRunAt)).toContain('mint-installation-token.mjs');
  });

  it('hands docker the PER-RUN minted env-file, not the static founder-PAT one', () => {
    const envFile = envFileArg(profile.launch);
    expect(envFile).toBeDefined();
    // Per-run: namespaced by conduction, so concurrent workers never share a token file.
    expect(envFile).toContain('{conduction_id}');
    // The mint's --out and docker's --env-file must be the SAME file, or the worker silently
    // launches with whatever the old file held — the fail-open this ticket exists to close.
    expect(profile.launch).toContain(`--out ${envFile}`);
  });

  it('deletes the minted env-file at reap so the credential does not outlive its worker', () => {
    const envFile = envFileArg(profile.launch);
    expect(envFile).toBeDefined();
    // B-761 reopen fix: the reap template now dispatches to a dedicated wrapper script rather than
    // an inline `rm -f` — confirm both that the profile points at the wrapper, and that the
    // wrapper's own body deletes the SAME per-run env-file the launch template minted (the
    // wrapper's $TICKET/$CONDUCTION_ID shell variables are the runtime form of the launch
    // template's {ticket}/{conduction_id} placeholders).
    expect(profile.reap).toContain('docker-worker-reap.sh');
    const dockerReapScript = readFileSync(dockerReapScriptPath, 'utf8');
    expect(dockerReapScript).toContain('rm -f "$ENV_FILE"');
    expect(dockerReapScript).toContain('$HOME/.harmony-conductions/$TICKET/$CONDUCTION_ID');
    expect(dockerReapScript).toContain('run.env');
  });

  it('never passes the token inline, where the host process table would expose it', () => {
    expect(profile.launch).not.toMatch(/-e\s+GIT_TOKEN/);
    expect(profile.launch).not.toMatch(/--env\s+GIT_TOKEN/);
    expect(profile.launch).not.toMatch(/GIT_TOKEN=/);
  });

  it('the mint script the template invokes actually exists', () => {
    // Guard the guard: a renamed script would otherwise leave the assertions above passing
    // against a template that fails at launch.
    expect(readFileSync(mintScriptPath, 'utf8')).toContain('export function composeEnvFile');
  });
});

// ------------------------------------------------------------------------------------------------
// B-754: the SECOND, alternative "cloud" launch profile (Cloud Run job execution in place of
// `docker run`). Selected via the SAME HARMONY_DAEMON_PROFILE env var — no new selection mechanism.
// The docker profile above stays completely untouched; these are NEW, additive describe blocks that
// exercise only the new profile + its two wrapper scripts. The daemon's scheduler/classify code is
// deliberately NOT exercised here — the whole point of the wrapper-script design is that the daemon
// never changes, so these tests pin the wrapper scripts' text instead.

const cloudProfilePath = fileURLToPath(
  new URL('../../container/daemon-profile.cloud.example.json', import.meta.url),
);
const cloudLaunchScriptPath = fileURLToPath(
  new URL('../../container/cloud-worker-launch.sh', import.meta.url),
);
const cloudReapScriptPath = fileURLToPath(
  new URL('../../container/cloud-worker-reap.sh', import.meta.url),
);

describe('daemon-profile.cloud.example.json shape', () => {
  it('is a valid { launch, reap } profile, structurally interchangeable with the docker one', () => {
    const profile = JSON.parse(readFileSync(cloudProfilePath, 'utf8')) as {
      launch: string;
      reap: string;
    };
    expect(typeof profile.launch).toBe('string');
    expect(profile.launch.length).toBeGreaterThan(0);
    expect(typeof profile.reap).toBe('string');
    expect(profile.reap.length).toBeGreaterThan(0);
  });

  it('carries the {conduction_id} / {ticket} placeholders on BOTH templates, same as the docker profile', () => {
    const profile = JSON.parse(readFileSync(cloudProfilePath, 'utf8')) as {
      launch: string;
      reap: string;
    };
    expect(profile.launch).toContain('{conduction_id}');
    expect(profile.launch).toContain('{ticket}');
    expect(profile.reap).toContain('{conduction_id}');
    expect(profile.reap).toContain('{ticket}');
  });

  it('carries the {model} placeholder on the launch template as a 4th positional arg (B-772 — cloud profile forwards the daemon-resolved per-leg model to the wrapper)', () => {
    const profile = JSON.parse(readFileSync(cloudProfilePath, 'utf8')) as { launch: string };
    expect(profile.launch).toContain("'{model}'");
  });

  it('points launch and reap at the two dedicated cloud wrapper scripts, not an inline docker/gcloud command', () => {
    const profile = JSON.parse(readFileSync(cloudProfilePath, 'utf8')) as {
      launch: string;
      reap: string;
    };
    expect(profile.launch).toContain('cloud-worker-launch.sh');
    expect(profile.reap).toContain('cloud-worker-reap.sh');
    // The whole point of the wrapper design: no `docker run` / `gcloud` invocation lives inline in
    // the profile JSON itself — all CLI ambiguity is absorbed inside the wrapper scripts.
    expect(profile.launch).not.toContain('docker run');
    expect(profile.launch).not.toMatch(/\bgcloud\b/);
  });

  it('both referenced wrapper scripts actually exist on disk', () => {
    expect(readFileSync(cloudLaunchScriptPath, 'utf8').length).toBeGreaterThan(0);
    expect(readFileSync(cloudReapScriptPath, 'utf8').length).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// B-761 reopen fix — docker-worker-reap.sh: EXECUTED miss-vs-kill exit-code contract.
//
// The old inline docker reap template (`docker rm -f ...; rm -f $ENV_FILE`) always exited 0
// because the trailing `rm -f` almost always succeeds — a genuinely-missing container's real
// `docker rm -f` exit code (1, with "No such container" on stderr) never surfaced. This wrapper
// re-derives a real three-way exit-code contract (0 = kill, 3 = routine miss, 1 = genuine
// unexpected error). Prose-pinned regex assertions against the script's TEXT alone are not trusted
// for this kind of exit-code-derivation logic (mirrors the write_exec_env_file() / release_lock()
// EXECUTED-test precedent above) — this block actually RUNS the real script against a stubbed
// `docker` on PATH and asserts the real process exit code.
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!SUBPROCESS_CAPABLE)('docker-worker-reap.sh: EXECUTED miss-vs-kill exit-code contract (B-761 reopen fix)', () => {
  /** Run the REAL docker-worker-reap.sh with a stubbed `docker` on PATH whose body is `dockerFakeBody`
   *  (a fake docker binary, so no real container runtime is required to run this test). Returns the
   *  real process's exit status + captured stderr — never throws on a nonzero exit. */
  function runDockerReap(dockerFakeBody: string): { status: number | null; stderr: string } {
    const dir = mkdtempSync(join(tmpdir(), 'b761-docker-reap-'));
    const fakeBinDir = join(dir, 'bin');
    mkdirSync(fakeBinDir);
    writeFileSync(join(fakeBinDir, 'docker'), `#!/usr/bin/env bash\n${dockerFakeBody}\n`, {
      mode: 0o700,
    });
    const homeDir = join(dir, 'home');
    mkdirSync(homeDir);

    try {
      execFileSync('bash', [dockerReapScriptPath, 'cond-test-1', 'B-761'], {
        env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}`, HOME: homeDir },
      });
      return { status: 0, stderr: '' };
    } catch (err) {
      const e = err as { status: number | null; stderr: Buffer | string };
      return { status: e.status, stderr: e.stderr.toString() };
    }
  }

  it('exits 0 when docker itself exits 0 (a real container was found and removed — the kill case)', () => {
    const result = runDockerReap('if [ "$1" = ps ]; then echo 3f2a9c1b7d5e; fi\nexit 0');
    expect(result.status).toBe(0);
  });

  it('exits 3 when the container does not exist — current Docker exits 0 (and 29.x prints nothing) for `rm -f` on an absent container (B-708)', () => {
    const result = runDockerReap('exit 0');
    expect(result.status).toBe(3);
  });

  it('exits 3 when docker exits nonzero with "No such container" in its output (the routine miss)', () => {
    const result = runDockerReap(
      'echo "Error response from daemon: No such container: harmony-worker-cond-test-1" >&2\nexit 1',
    );
    expect(result.status).toBe(3);
  });

  it('exits 1 and prints the captured output to stderr on a genuine, unexpected docker error — NOT swallowed into 0 or 3', () => {
    const result = runDockerReap('echo "Cannot connect to the Docker daemon" >&2\nexit 1');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cannot connect to the Docker daemon');
  });
});

describe('B-717 restart reconciliation: both example profiles carry an optional probe template + maxConcurrentWorkers', () => {
  it('daemon-profile.example.json (local-docker) carries probe + maxConcurrentWorkers', () => {
    const profile = JSON.parse(readFileSync(profilePath, 'utf8')) as {
      probe?: string;
      maxConcurrentWorkers?: number;
    };
    expect(profile.probe).toContain('{conduction_id}');
    expect(profile.probe).toContain('docker ps');
    expect(typeof profile.maxConcurrentWorkers).toBe('number');
    expect(profile.maxConcurrentWorkers).toBeGreaterThan(0);
  });

  it('daemon-profile.cloud.example.json carries probe + maxConcurrentWorkers, pointing at the dedicated probe wrapper', () => {
    const profile = JSON.parse(readFileSync(cloudProfilePath, 'utf8')) as {
      probe?: string;
      maxConcurrentWorkers?: number;
    };
    expect(profile.probe).toContain('cloud-worker-probe.sh');
    expect(profile.probe).toContain('{conduction_id}');
    expect(profile.probe).toContain('{ticket}');
    expect(typeof profile.maxConcurrentWorkers).toBe('number');
    expect(profile.maxConcurrentWorkers).toBeGreaterThan(0);
  });

  it('cloud-worker-probe.sh exists, exits 0 when an incomplete execution is found and non-zero otherwise, and never parses worker stdout', () => {
    const probeScriptPath = fileURLToPath(new URL('../../container/cloud-worker-probe.sh', import.meta.url));
    const script = readFileSync(probeScriptPath, 'utf8');
    expect(script.length).toBeGreaterThan(0);
    expect(script).toContain("metadata.labels.conduction-id=$CONDUCTION_ID AND status.completionTime=''");
    expect(script).toMatch(/exit 0 # found/);
    expect(script).toMatch(/exit 1 # not found/);
  });
});

describe('cloud-worker-launch.sh: exit-code contract (accepted design cf579f0f pt.1, B-717 lock-narrowing)', () => {
  const script = readFileSync(cloudLaunchScriptPath, 'utf8');

  it('fires the execution WITHOUT --wait (B-717 plan-gate correction 1) and does NOT trust the submit exit code for classification', () => {
    expect(script).toContain('gcloud run jobs execute');
    // --wait is gone from the execute call itself — search only that invocation's flag block.
    const executeMatch = /^gcloud run jobs execute "\$HARMONY_CLOUD_RUN_JOB"/m.exec(script);
    expect(executeMatch).not.toBeNull();
    const executeAt = executeMatch!.index;
    const submitExitAt = script.indexOf('EXECUTE_SUBMIT_EXIT=$?', executeAt);
    expect(submitExitAt).toBeGreaterThan(executeAt);
    const executeInvocation = script.slice(executeAt, submitExitAt);
    expect(executeInvocation).not.toMatch(/--wait\b/);
    // The submit exit code is captured into a variable, never `exit $?` right after it.
    expect(script).toMatch(/EXECUTE_SUBMIT_EXIT=\$\?/);
  });

  it('ALWAYS makes an authoritative describe call (via the post-lock poll loop), regardless of the execute submit exit code', () => {
    expect(script).toContain('gcloud run jobs executions describe');
    // The describe calls must not be gated behind a check of the submit exit code succeeding.
    const firstDescribeAt = script.indexOf('gcloud run jobs executions describe');
    const guard = script.slice(0, firstDescribeAt);
    expect(guard).not.toMatch(/if\s*\[\s*"\$EXECUTE_SUBMIT_EXIT"\s*-eq\s*0\s*\]/);
  });

  it('parses status.succeededCount/failedCount/completionTime — the documented resource shape — not status.conditions', () => {
    expect(script).toContain('status.succeededCount');
    expect(script).toContain('status.failedCount');
    expect(script).toContain('status.completionTime');
    expect(script).not.toContain('status.conditions');
  });

  it('treats "neither succeeded nor failed yet" as dirty (exit 1), never as a guessed success', () => {
    // succeeded branch exits 0, everything else (including the still-reconciling fallthrough) is 1.
    const exitZeroCount = (script.match(/exit 0/g) ?? []).length;
    expect(exitZeroCount).toBe(1);
    expect(script).toMatch(/treating as dirty/);
  });

  it('parses the describe result via null-safe --format=json + jq, never the field-shifting --format=value(...) form (B-754-element fix, 2026-08-04)', () => {
    // `--format=value(...)` prints tab/space-separated columns and silently drops a null/absent
    // column instead of an empty field, so `read` shifts the remaining fields left — a FAILED
    // execution (succeededCount null, failedCount=1) would parse as SUCCEEDED=1. Pin the fix: the
    // describe call for SUCCEEDED/FAILED/COMPLETION must use --format=json piped into jq, and must
    // NOT use the value(...) form for this parse.
    const describeAt = script.indexOf('gcloud run jobs executions describe');
    const readEnd = script.indexOf(')', script.indexOf('read -r SUCCEEDED FAILED COMPLETION'));
    const describeBlock = script.slice(describeAt, readEnd);
    expect(describeBlock).not.toMatch(/--format='value\(status\.succeededCount/);
    expect(describeBlock).toContain('--format=json');
    expect(describeBlock).toMatch(/\|\s*jq -r/);
    expect(describeBlock).toMatch(/\.status\.succeededCount \/\/ 0/);
    expect(describeBlock).toMatch(/\.status\.failedCount \/\/ 0/);
    expect(describeBlock).toMatch(/\.status\.completionTime \/\/ ""/);
  });

  it('carries the SMOKE-TEST GAP comment at the parsing site, verbatim marker', () => {
    expect(script).toContain('SMOKE-TEST GAP (accepted design cf579f0f pt.1)');
    expect(script).toContain('status.succeededCount/failedCount/completionTime');
  });

  it('the SMOKE-TEST GAP comment is marked CONFIRMED via live observation, not left hedged', () => {
    expect(script).toContain('CONFIRMED via live observation (2026-08-03)');
    expect(script).not.toContain('status.conditions');
  });
});

describe('cloud-worker-launch.sh + cloud-worker-reap.sh: label-based execute/reap (accepted design cf579f0f pt.2)', () => {
  const launchScript = readFileSync(cloudLaunchScriptPath, 'utf8');
  const reapScript = readFileSync(cloudReapScriptPath, 'utf8');

  it('launch labels the JOB DEFINITION with conduction-id via `update --update-labels` (B-754 reopened: `execute` has no `--labels` flag)', () => {
    const updateMatch = /^gcloud run jobs update "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    expect(updateMatch).not.toBeNull();
    const updateAt = updateMatch!.index;
    const updateEnd = launchScript.indexOf('\n\n', updateAt);
    const updateInvocation = launchScript.slice(updateAt, updateEnd);
    expect(updateInvocation).toMatch(/--update-labels="conduction-id=\$CONDUCTION_ID"/);
  });

  it('never puts a `--labels` flag on the `execute` call — `gcloud run jobs execute` has no such flag (confirmed live, B-754 reopened)', () => {
    const executeMatch = /^gcloud run jobs execute "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    expect(executeMatch).not.toBeNull();
    const executeAt = executeMatch!.index;
    const executeExitAt = launchScript.indexOf('EXECUTE_SUBMIT_EXIT=$?', executeAt);
    const executeInvocation = launchScript.slice(executeAt, executeExitAt);
    expect(executeInvocation).not.toMatch(/--labels=/);
  });

  it('reap resolves the execution by that SAME conduction-id label — never a caller-assigned name', () => {
    expect(reapScript).toContain('executions list');
    expect(reapScript).toContain('metadata.labels.conduction-id=$CONDUCTION_ID');
  });

  it('reap cancels the resolved execution asynchronously and tolerates "not found" as a no-op', () => {
    expect(reapScript).toContain('executions cancel');
    expect(reapScript).toContain('--async');
    // Tolerance mirrors today's `docker rm -f` no-op-on-absent pattern: `|| true` at the call site.
    const cancelAt = reapScript.lastIndexOf('executions cancel');
    const cancelStatement = reapScript.slice(cancelAt, reapScript.indexOf('\n\n', cancelAt) + 1);
    expect(cancelStatement).toContain('|| true');
  });

  it('carries the CONFIRM AT VERIFY cancel-unblocks-wait comment at the cancel call site', () => {
    expect(reapScript).toContain('CONFIRM AT VERIFY (accepted design cf579f0f pt.2)');
    expect(reapScript).toMatch(/does a pending `execute --wait` actually/);
  });

  it('the cancel-unblocks-wait comment is marked CONFIRMED via live observation, not left hedged', () => {
    expect(reapScript).toContain('CONFIRMED (2026-08-03)');
    expect(reapScript).toMatch(/unblocked a pending `execute --wait`/);
  });
});

describe.skipIf(!SUBPROCESS_CAPABLE)('cloud-worker-launch.sh + cloud-worker-reap.sh: per-run env-file + credential handling (accepted design cf579f0f pt.3)', () => {
  const launchScript = readFileSync(cloudLaunchScriptPath, 'utf8');
  const reapScript = readFileSync(cloudReapScriptPath, 'utf8');

  it('mints the per-run env-file WITH --base "$HOME/.harmony-container.env" (B-726 followup, 2026-08-04 live probe: the prior no-base form was the root cause of the ack flag never reaching the cloud container)', () => {
    expect(launchScript).toContain('mint-installation-token.mjs');
    expect(launchScript).toContain('--out "$ENV_FILE"');
    // Matches the local docker profile's launch template exactly (daemon-profile.example.json's
    // `launch` field mints WITH --base $HOME/.harmony-container.env) — the --base flag must appear
    // on the mint invocation, immediately before --out.
    expect(launchScript).toMatch(
      /mint-installation-token\.mjs" --base "\$HOME\/\.harmony-container\.env" --out "\$ENV_FILE"/,
    );
  });

  it('namespaces the minted env-file by BOTH {ticket} and {conduction_id} (same discipline as the docker profile)', () => {
    expect(launchScript).toContain('$HOME/.harmony-conductions/$TICKET/$CONDUCTION_ID');
  });

  it('B-846/B-718: passes --conduction-id "$CONDUCTION_ID" --run-config "$RUN_CONFIG_JSON" on the SAME mint invocation, with NO --run-config-path (inline delivery, not the mounted-file form the docker profile uses)', () => {
    const mintAt = launchScript.indexOf('mint-installation-token.mjs" --base');
    expect(mintAt).toBeGreaterThanOrEqual(0);
    const mintLineEnd = launchScript.indexOf('\n', mintAt);
    const mintInvocation = launchScript.slice(mintAt, mintLineEnd);
    expect(mintInvocation).toContain('--conduction-id "$CONDUCTION_ID"');
    // B-718: RUN_CONFIG_JSON now carries the caller's third positional arg (default '{}' —
    // see the byte-for-byte-fallback test below), replacing the B-846 hardcoded '{}'.
    expect(mintInvocation).toContain('--run-config "$RUN_CONFIG_JSON"');
    expect(mintInvocation).not.toContain('--run-config-path');
  });

  // B-718 reopen fix: `RUN_CONFIG_JSON="${3:-{}}"` looked right but is a real bash quoting bug —
  // `${3:-...}` terminates at the FIRST `}`, so bash actually parses this as `${3:-{}` (default
  // value `{`) followed by a stray literal `}` appended to whatever `$3` holds. A prose/regex pin
  // against that exact source text would have PASSED against the bug forever — this block EXECUTES
  // the real acquisition lines instead (same discipline as the write_exec_env_file()/release_lock()
  // EXECUTED blocks elsewhere in this file), so a quoting regression breaks the test, not just its
  // prose.
  describe('EXECUTED RUN_CONFIG_JSON default/passthrough resolution (B-718 reopen fix — bash quoting bug)', () => {
    /** Extract the two-line DEFAULT_RUN_CONFIG/RUN_CONFIG_JSON acquisition, verbatim from the live
     *  script text, and run it in a tiny harness with the given positional args. Returns exactly
     *  what bash resolves RUN_CONFIG_JSON to. */
    function runRunConfigResolution(thirdArg: string | undefined): string {
      const at = launchScript.indexOf("DEFAULT_RUN_CONFIG='{}'");
      expect(at).toBeGreaterThanOrEqual(0);
      const end = launchScript.indexOf('\n', launchScript.indexOf('RUN_CONFIG_JSON=', at));
      expect(end).toBeGreaterThan(at);
      const acquisition = launchScript.slice(at, end);

      const dir = mkdtempSync(join(tmpdir(), 'b718-run-config-json-'));
      const scriptFile = join(dir, 'harness.sh');
      const resultFile = join(dir, 'result');
      const harness = [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        acquisition,
        `printf '%s' "$RUN_CONFIG_JSON" > "${resultFile}"`,
        '',
      ].join('\n');
      writeFileSync(scriptFile, harness, { mode: 0o700 });

      const args = thirdArg === undefined ? [] : ['ignored-1', 'ignored-2', thirdArg];
      execFileSync('bash', [scriptFile, ...args]);
      return readFileSync(resultFile, 'utf8');
    }

    it("resolves to the literal two-character string '{}' when invoked with no third positional arg", () => {
      expect(runRunConfigResolution(undefined)).toBe('{}');
    });

    it('resolves to exactly the given third arg, with no stray trailing brace, when one is supplied', () => {
      const arg = '{"session_resume":{"enabled":true}}';
      expect(runRunConfigResolution(arg)).toBe(arg);
    });
  });

  it('reap deletes the SAME per-run minted env-file the launch wrapper wrote', () => {
    expect(reapScript).toContain('rm -f "$ENV_FILE"');
    expect(reapScript).toContain('$HOME/.harmony-conductions/$TICKET/$CONDUCTION_ID');
    expect(reapScript).toContain('/run.env');
    expect(launchScript).toContain('/run.env');
  });

  it('passes GIT_TOKEN via the `update --env-vars-file` call, never via a nonexistent `execute --update-env-vars-file` flag', () => {
    expect(launchScript).toContain('gcloud run jobs update');
    expect(launchScript).toContain('--env-vars-file="$EXEC_ENV_FILE"');
    // CONFIRMED via a live `gcloud run jobs execute --help` check (2026-08-03): `execute` has no
    // file-based env-vars flag at all, so the (nonexistent) flag USAGE must never appear anywhere in
    // the script — the flag NAME may still appear in prose explaining why it was dropped.
    expect(launchScript).not.toContain('--update-env-vars-file=');
    // No inline KEY=VALUE form anywhere in the script either.
    expect(launchScript).not.toMatch(/--update-env-vars=/);
  });

  it('issues the `update` call and then the `execute` call as two sequential gcloud invocations, in that order, before wait-classification logic runs', () => {
    // Match the REAL invocations (start of line, no leading `#`), not prose mentions of the same
    // words inside comments.
    const updateMatch = /^gcloud run jobs update "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    const executeMatch = /^gcloud run jobs execute "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    expect(updateMatch).not.toBeNull();
    expect(executeMatch).not.toBeNull();
    const updateAt = updateMatch!.index;
    const executeAt = executeMatch!.index;
    const executeExitAt = launchScript.indexOf('EXECUTE_SUBMIT_EXIT=$?');
    const describeAt = launchScript.indexOf('gcloud run jobs executions describe');

    expect(updateAt).toBeGreaterThan(0);
    expect(executeAt).toBeGreaterThan(updateAt); // update strictly before execute
    expect(executeExitAt).toBeGreaterThan(executeAt);
    expect(describeAt).toBeGreaterThan(executeExitAt); // wait-classification logic runs after both

    // The `execute` call itself carries no env-vars flag anymore — the env now rides the job
    // definition the `update` call above just set.
    const executeInvocation = launchScript.slice(executeAt, executeExitAt);
    expect(executeInvocation).not.toMatch(/--env-vars-file/);
    expect(executeInvocation).not.toMatch(/--update-env-vars/);
  });

  it('the exec-env-vars file is deleted immediately after the execute call, not deferred to reap', () => {
    const executeMatch = /^gcloud run jobs execute "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    expect(executeMatch).not.toBeNull();
    const afterExecute = launchScript.slice(executeMatch!.index);
    expect(afterExecute).toMatch(/rm -f "\$EXEC_ENV_FILE"/);
  });

  it('never puts GIT_TOKEN inline on either the `update` or `execute` gcloud command lines', () => {
    const updateMatch = /^gcloud run jobs update "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    expect(updateMatch).not.toBeNull();
    const updateAt = updateMatch!.index;
    const updateEnd = launchScript.indexOf('\n\n', updateAt);
    const updateInvocation = launchScript.slice(updateAt, updateEnd);
    expect(updateInvocation).not.toMatch(/GIT_TOKEN=/);
    expect(updateInvocation).not.toMatch(/-e\s+GIT_TOKEN/);
    expect(updateInvocation).not.toMatch(/--env\s+GIT_TOKEN/);

    const executeMatch = /^gcloud run jobs execute "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    expect(executeMatch).not.toBeNull();
    const executeAt = executeMatch!.index;
    const flagBlockEnd = launchScript.indexOf('EXECUTE_SUBMIT_EXIT=$?', executeAt);
    const executeInvocation = launchScript.slice(executeAt, flagBlockEnd);
    expect(executeInvocation).not.toMatch(/GIT_TOKEN=/);
    expect(executeInvocation).not.toMatch(/-e\s+GIT_TOKEN/);
    expect(executeInvocation).not.toMatch(/--env\s+GIT_TOKEN/);
  });

  it('isolates the env-vars-file construction in its own function, with the flag/format gap now CONFIRMED resolved there', () => {
    expect(launchScript).toMatch(/write_exec_env_file\s*\(\)\s*\{/);
    const fnAt = launchScript.indexOf('write_exec_env_file() {');
    const fnBody = launchScript.slice(fnAt, launchScript.indexOf('\n}', fnAt));
    expect(fnBody).toContain('CONFIRMED (2026-08-03, live `gcloud run jobs execute --help` check)');
    expect(fnBody).toMatch(/has NO file-based env-vars flag at all/);
    // The flag that does not exist must never appear as an actual USAGE (trailing `=`) — mentioning
    // its bare name in prose, to explain why it was dropped, is fine and expected.
    expect(fnBody).not.toContain('--update-env-vars-file=');
  });

  it("conditionally forwards HARMONY_PLUGIN_POSTURE, sourced from the minted env-file rather than the wrapper's own invoking environment (B-726 followup mechanism, re-keyed onto the single posture var by B-803)", () => {
    // `update --env-vars-file` REPLACES the job's entire literal env set (documented at length
    // around this function), so the posture var has no other channel to reach the cloud
    // container's provision.sh ref/target fidelity check (the guard B-726 itself added, now
    // re-keyed by B-803 onto HARMONY_PLUGIN_POSTURE). It must be written ONLY when the wrapper's
    // own environment actually carries it — never unconditionally, so a cloud launch with no
    // posture set still fails closed exactly as provision.sh intends (defaults to "main",
    // unacknowledged).
    const fnAt = launchScript.indexOf('write_exec_env_file() {');
    const fnBody = launchScript.slice(fnAt, launchScript.indexOf('\n}', fnAt));
    expect(fnBody).toContain('HARMONY_PLUGIN_POSTURE');
    expect(fnBody).toMatch(/if \[ -n "\$\{HARMONY_PLUGIN_POSTURE:-\}" \]; then/);
    const guardMatch = /if \[ -n "\$\{HARMONY_PLUGIN_POSTURE:-\}" \]; then([\s\S]*?)\n\s*fi/.exec(
      fnBody,
    );
    expect(guardMatch).not.toBeNull();
    expect(guardMatch![1]).toMatch(
      /printf 'HARMONY_PLUGIN_POSTURE: "%s"\\n' "\$HARMONY_PLUGIN_POSTURE"/,
    );
  });

  it('acquires HARMONY_PLUGIN_POSTURE from the SAME minted $ENV_FILE as GIT_TOKEN, via grep + cut, with no non-empty check (unlike GIT_TOKEN — an unset posture must still fail closed downstream)', () => {
    const gitTokenAt = launchScript.indexOf('GIT_TOKEN="$(grep -m1');
    expect(gitTokenAt).toBeGreaterThanOrEqual(0);
    const postureAt = launchScript.indexOf('HARMONY_PLUGIN_POSTURE="$(grep -m1');
    expect(postureAt).toBeGreaterThanOrEqual(0);
    // The posture acquisition must come from the launch script (step 1), strictly AFTER the
    // GIT_TOKEN acquisition + its non-empty check, and strictly BEFORE write_exec_env_file() is
    // defined — i.e. it is a step-1 local shell variable, not something write_exec_env_file()
    // itself derives.
    const fnAt = launchScript.indexOf('write_exec_env_file() {');
    expect(postureAt).toBeGreaterThan(gitTokenAt);
    expect(postureAt).toBeLessThan(fnAt);

    const postureLineEnd = launchScript.indexOf('\n', postureAt);
    const postureLine = launchScript.slice(postureAt, postureLineEnd);
    expect(postureLine).toContain("grep -m1 '^HARMONY_PLUGIN_POSTURE=' \"$ENV_FILE\"");
    expect(postureLine).toContain('cut -d= -f2-');
    // Deliberately no `-z`/non-empty guard on this line (contrast with GIT_TOKEN's immediately
    // preceding `if [ -z "$GIT_TOKEN" ]; then ... exit 1; fi`).
    expect(postureLine).not.toMatch(/-z "\$HARMONY_PLUGIN_POSTURE"/);
  });

  describe('EXECUTED write_exec_env_file() behavior (B-726 followup mechanism, B-803 posture var — prose-pinned contract tests alone are not trusted for this wrapper)', () => {
    // Three consecutive cloud-path defects in this wrapper (the env-file subset gap, the
    // describe-result field-shift, and a missing --base) each passed prose-pinned contract
    // tests (regex assertions against the script's TEXT) and were only caught live. This block
    // actually EXECUTES the real acquisition lines + write_exec_env_file() body, extracted
    // VERBATIM from the live script text (never hand-retyped), so drift in the script's real
    // logic breaks this test too, not just its prose.

    /** Extract the single line in `script` that begins with `marker`, verbatim. */
    function extractLine(script: string, marker: string): string {
      const at = script.indexOf(marker);
      expect(at).toBeGreaterThanOrEqual(0);
      const end = script.indexOf('\n', at);
      expect(end).toBeGreaterThan(at);
      return script.slice(at, end);
    }

    /** Extract the full `write_exec_env_file() { ... }` function definition, closing brace included. */
    function extractFunctionBody(script: string): string {
      const fnAt = script.indexOf('write_exec_env_file() {');
      expect(fnAt).toBeGreaterThanOrEqual(0);
      const closeAt = script.indexOf('\n}', fnAt);
      expect(closeAt).toBeGreaterThan(fnAt);
      return script.slice(fnAt, closeAt + 2); // include the closing "\n}"
    }

    function runWriteExecEnvFile(fixtureEnvContent: string): string {
      const dir = mkdtempSync(join(tmpdir(), 'b803-write-exec-env-'));
      const envFile = join(dir, 'run.env');
      const outFile = join(dir, 'exec-env-vars.yaml');
      const scriptFile = join(dir, 'harness.sh');

      writeFileSync(envFile, fixtureEnvContent);

      const gitTokenAcquisition = extractLine(launchScript, 'GIT_TOKEN="$(grep -m1');
      const postureAcquisition = extractLine(
        launchScript,
        'HARMONY_PLUGIN_POSTURE="$(grep -m1',
      );
      // B-846: run-config seam acquisition line — same extraction discipline as GIT_TOKEN/posture
      // above, so drift in the real acquisition line breaks this EXECUTED test too.
      const runConfigAcquisition = extractLine(
        launchScript,
        'HARMONY_RUN_CONFIG_JSON="$(grep -m1',
      );
      // B-772: model seam acquisition line — same extraction discipline as GIT_TOKEN/posture/
      // run-config above, so drift in the real acquisition line breaks this EXECUTED test too.
      const modelAcquisition = extractLine(launchScript, 'HARMONY_MODEL="$(grep -m1');
      // B-963: credential-horizon seam acquisition line — same extraction discipline as the
      // seams above, so drift in the real acquisition line breaks this EXECUTED test too.
      const expiresAtAcquisition = extractLine(
        launchScript,
        'GIT_TOKEN_EXPIRES_AT="$(grep -m1',
      );
      // B-1020: leg seam acquisition line — same extraction discipline as GIT_TOKEN/posture/
      // run-config/model above, so drift in the real acquisition line breaks this EXECUTED test too.
      const legAcquisition = extractLine(launchScript, 'HARMONY_LEG="$(grep -m1');
      // B-1478: the plugin source seam, extracted the same way.
      const pluginSourceAcquisition = extractLine(launchScript, 'HARMONY_PLUGIN_SOURCE="$(grep -m1');
      const pluginReleaseUrlAcquisition = extractLine(launchScript, 'HARMONY_PLUGIN_RELEASE_URL="$(grep -m1');
      const fnBody = extractFunctionBody(launchScript);

      const harness = [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'CONDUCTION_ID="cond-test-1"',
        'TICKET="B-803"',
        // B-788: write_exec_env_file() now unconditionally reads this knob (declared outside the
        // function, in the config-knobs section) — the harness must set it, same as it already
        // does for CONDUCTION_ID/TICKET, or the extracted function body hits `set -u`'s unbound
        // variable error.
        'HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT="/mnt/harmony-transcripts-test"',
        `ENV_FILE="${envFile}"`,
        gitTokenAcquisition,
        postureAcquisition,
        runConfigAcquisition,
        modelAcquisition,
        expiresAtAcquisition,
        legAcquisition,
        pluginSourceAcquisition,
        pluginReleaseUrlAcquisition,
        fnBody,
        `write_exec_env_file "${outFile}"`,
        '',
      ].join('\n');

      writeFileSync(scriptFile, harness, { mode: 0o700 });
      execFileSync('bash', [scriptFile]);

      return readFileSync(outFile, 'utf8');
    }

    it('B-1478: plugin_source / plugin_release reach the Cloud Run worker env through config and mint', () => {
      const url = 'https://abcdefghijklmnop.supabase.co/functions/v1/plugin-download';
      const output = runWriteExecEnvFile(channelEnv('cloud', 'prod', { plugin_source: 'release', plugin_release: { base_url: url } }));
      expect(output).toContain('HARMONY_PLUGIN_SOURCE: "release"\n');
      expect(output).toContain(`HARMONY_PLUGIN_RELEASE_URL: "${url}"\n`);
      expect(output).toContain('HARMONY_PLUGIN_POSTURE: "prod"');
    });

    it('B-1478: absent setting forwards neither variable (the env file is what it was)', () => {
      const output = runWriteExecEnvFile(channelEnv('cloud', 'prod'));
      expect(output).not.toMatch(/HARMONY_PLUGIN_(SOURCE|RELEASE_URL)/);
    });

    it('B-1478: a value that could break the quoted YAML line is dropped, never forwarded', () => {
      const output = runWriteExecEnvFile(['GIT_TOKEN=ghs_dummytoken', 'HARMONY_PLUGIN_SOURCE=release', 'HARMONY_PLUGIN_RELEASE_URL=https://x.test/a"b', ''].join('\n'));
      expect(output).toContain('HARMONY_PLUGIN_SOURCE: "release"');
      expect(output).not.toContain('HARMONY_PLUGIN_RELEASE_URL');
    });

    it('a staging project explicitly reaches the Cloud Run worker env through config and mint', () => {
      const output = runWriteExecEnvFile(channelEnv('cloud'));
      expect(output).toContain('HARMONY_PLUGIN_POSTURE: "ack:staging"');
    });

    it('produces HARMONY_PLUGIN_POSTURE: "ack:main" in the output YAML when the fixture minted env-file carries the posture', () => {
      const output = runWriteExecEnvFile(
        ['GIT_TOKEN=ghs_dummytoken', 'HARMONY_PLUGIN_POSTURE=ack:main', ''].join('\n'),
      );
      expect(output).toContain('CONDUCTION_ID: "cond-test-1"');
      expect(output).toContain('TICKET: "B-803"');
      expect(output).toContain('GIT_TOKEN: "ghs_dummytoken"');
      expect(output).toContain('HARMONY_PLUGIN_POSTURE: "ack:main"');
      // B-788: always forwarded, regardless of posture.
      expect(output).toContain('HARMONY_TRANSCRIPT_MOUNT_ROOT: "/mnt/harmony-transcripts-test"');
    });

    it('omits the HARMONY_PLUGIN_POSTURE line entirely when the fixture minted env-file does not carry it', () => {
      const output = runWriteExecEnvFile(['GIT_TOKEN=ghs_dummytoken', ''].join('\n'));
      expect(output).toContain('CONDUCTION_ID: "cond-test-1"');
      expect(output).toContain('TICKET: "B-803"');
      expect(output).toContain('GIT_TOKEN: "ghs_dummytoken"');
      expect(output).not.toContain('HARMONY_PLUGIN_POSTURE');
      // B-788: forwarded regardless of whether HARMONY_PLUGIN_POSTURE is present.
      expect(output).toContain('HARMONY_TRANSCRIPT_MOUNT_ROOT: "/mnt/harmony-transcripts-test"');
    });

    // B-846: run-config seam — EXECUTED (not just prose-pinned), matching this describe block's own
    // stated rationale for the adjacent HARMONY_PLUGIN_POSTURE coverage above.
    it('produces HARMONY_RUN_CONFIG_JSON in the output YAML, verbatim, when the fixture minted env-file carries it', () => {
      const output = runWriteExecEnvFile(
        ['GIT_TOKEN=ghs_dummytoken', 'HARMONY_RUN_CONFIG_JSON=e30=', ''].join('\n'),
      );
      expect(output).toContain('HARMONY_RUN_CONFIG_JSON: "e30="');
    });

    it('omits the HARMONY_RUN_CONFIG_JSON line entirely when the fixture minted env-file does not carry it', () => {
      const output = runWriteExecEnvFile(['GIT_TOKEN=ghs_dummytoken', ''].join('\n'));
      expect(output).not.toContain('HARMONY_RUN_CONFIG_JSON');
    });

    // B-772: model seam — EXECUTED (not just prose-pinned), matching this describe block's own
    // stated rationale for the adjacent HARMONY_PLUGIN_POSTURE/HARMONY_RUN_CONFIG_JSON coverage
    // above.
    it('produces HARMONY_MODEL in the output YAML, verbatim, when the fixture minted env-file carries it', () => {
      const output = runWriteExecEnvFile(
        ['GIT_TOKEN=ghs_dummytoken', 'HARMONY_MODEL=claude-sonnet-5', ''].join('\n'),
      );
      expect(output).toContain('HARMONY_MODEL: "claude-sonnet-5"');
    });

    it('omits the HARMONY_MODEL line entirely when the fixture minted env-file does not carry it', () => {
      const output = runWriteExecEnvFile(['GIT_TOKEN=ghs_dummytoken', ''].join('\n'));
      expect(output).not.toContain('HARMONY_MODEL');
    });

    // B-963: credential-horizon seam — EXECUTED (not just prose-pinned), matching this describe
    // block's own stated rationale for the adjacent seam coverage above. This is the regression
    // test for the gap an accept-with-remark reshape surfaced: the cloud profile cherry-picks
    // named vars rather than forwarding the whole minted env-file, so GIT_TOKEN_EXPIRES_AT must
    // be explicitly wired here or it silently never reaches the one profile Harmony runs.
    it('produces GIT_TOKEN_EXPIRES_AT in the output YAML, verbatim, when the fixture minted env-file carries it', () => {
      const output = runWriteExecEnvFile(
        ['GIT_TOKEN=ghs_dummytoken', 'GIT_TOKEN_EXPIRES_AT=2026-10-06T13:00:00Z', ''].join('\n'),
      );
      expect(output).toContain('GIT_TOKEN_EXPIRES_AT: "2026-10-06T13:00:00Z"');
    });

    it('omits the GIT_TOKEN_EXPIRES_AT line entirely when the fixture minted env-file does not carry it', () => {
      const output = runWriteExecEnvFile(['GIT_TOKEN=ghs_dummytoken', ''].join('\n'));
      expect(output).not.toContain('GIT_TOKEN_EXPIRES_AT');
    });

    // B-1020: leg seam — EXECUTED (not just prose-pinned), matching this describe block's own
    // stated rationale for the adjacent HARMONY_PLUGIN_POSTURE/HARMONY_RUN_CONFIG_JSON/HARMONY_MODEL
    // coverage above.
    it('produces HARMONY_LEG in the output YAML, verbatim, when the fixture minted env-file carries it', () => {
      const output = runWriteExecEnvFile(
        ['GIT_TOKEN=ghs_dummytoken', 'HARMONY_LEG=3', ''].join('\n'),
      );
      expect(output).toContain('HARMONY_LEG: "3"');
    });

    it('omits the HARMONY_LEG line entirely when the fixture minted env-file does not carry it', () => {
      const output = runWriteExecEnvFile(['GIT_TOKEN=ghs_dummytoken', ''].join('\n'));
      expect(output).not.toContain('HARMONY_LEG');
    });

    it('ALWAYS forwards HARMONY_CONDUCTION_ID from the wrapper\'s own $CONDUCTION_ID (never from the minted env-file — no acquisition line needed for it)', () => {
      const output = runWriteExecEnvFile(['GIT_TOKEN=ghs_dummytoken', ''].join('\n'));
      expect(output).toContain('HARMONY_CONDUCTION_ID: "cond-test-1"');
      // The pre-existing, differently-purposed CONDUCTION_ID line (no HARMONY_ prefix) must remain
      // untouched alongside the new one.
      expect(output).toContain('CONDUCTION_ID: "cond-test-1"');
    });
  });

  it('the mint script the cloud template invokes actually exists and is the same shared script', () => {
    expect(readFileSync(mintScriptPath, 'utf8')).toContain('export function composeEnvFile');
  });

  it('documents the inline --update-env-vars merge-override without adopting it for GIT_TOKEN, and softens the token-out-of-spec claim', () => {
    const fnAt = launchScript.indexOf('write_exec_env_file() {');
    const fnBody = launchScript.slice(fnAt, launchScript.indexOf('\n}', fnAt));
    // Flatten wrapped comment lines (strip the leading `# `/`  # ` continuation) so prose assertions
    // aren't brittle to exactly where a sentence happens to wrap.
    const flat = fnBody.replace(/\n\s*#\s?/g, ' ');
    expect(flat).toMatch(/inline `--update-env-vars` merge-override/);
    expect(flat).toMatch(/merge-override/);
    // Honesty fix (live smoke probe, 2026-08-03): the token lands in the spec either way — the
    // file-based route's benefit is keeping it off argv/process list, not off the spec.
    expect(flat).toMatch(/lands in the job\/execution spec metadata either way/);
    expect(flat).toMatch(/argv\/process list/);
    // still file-based for GIT_TOKEN — the security contract this describe block enforces
    expect(launchScript).toContain('--env-vars-file="$EXEC_ENV_FILE"');
    expect(launchScript).not.toContain('--update-env-vars-file=');
  });
});

// B-772: the daemon's resolved per-leg model, forwarded to the cloud profile's wrapper as a
// FOURTH positional arg (mirrors RUN_CONFIG_JSON's own THIRD-positional-arg precedent above).
// EXECUTES the real acquisition line and the real MINT_MODEL_FLAG conditional-build block —
// same "prose-pinned regex alone is not trusted for this wrapper" discipline as the
// RUN_CONFIG_JSON / write_exec_env_file() EXECUTED blocks elsewhere in this file.
describe.skipIf(!SUBPROCESS_CAPABLE)('cloud-worker-launch.sh: B-772 MODEL positional arg + conditional --model forwarding to mint', () => {
  const launchScript = readFileSync(cloudLaunchScriptPath, 'utf8');

  describe('EXECUTED MODEL positional-arg resolution', () => {
    /** Extract the single `MODEL="${4:-}"` acquisition line verbatim and run it in a tiny harness
     *  with the given positional args. Returns exactly what bash resolves MODEL to. */
    function runModelResolution(fourthArg: string | undefined): string {
      const at = launchScript.indexOf('MODEL="${4:-}"');
      expect(at).toBeGreaterThanOrEqual(0);
      const end = launchScript.indexOf('\n', at);
      const acquisition = launchScript.slice(at, end);

      const dir = mkdtempSync(join(tmpdir(), 'b772-cloud-model-'));
      const scriptFile = join(dir, 'harness.sh');
      const resultFile = join(dir, 'result');
      const harness = [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        acquisition,
        `printf '%s' "$MODEL" > "${resultFile}"`,
        '',
      ].join('\n');
      writeFileSync(scriptFile, harness, { mode: 0o700 });

      const args =
        fourthArg === undefined
          ? ['ignored-1', 'ignored-2', 'ignored-3']
          : ['ignored-1', 'ignored-2', 'ignored-3', fourthArg];
      execFileSync('bash', [scriptFile, ...args]);
      return readFileSync(resultFile, 'utf8');
    }

    it('resolves to the empty string when invoked with no fourth positional arg (not a default like RUN_CONFIG_JSON)', () => {
      expect(runModelResolution(undefined)).toBe('');
    });

    it('resolves to exactly the given fourth arg when one is supplied', () => {
      expect(runModelResolution('claude-sonnet-5')).toBe('claude-sonnet-5');
    });
  });

  describe('EXECUTED conditional --model forwarding to the mint invocation', () => {
    /** Extract the MINT_MODEL_FLAG conditional-build block through the mint `node` invocation
     *  line, verbatim. */
    function extractMintBlock(): string {
      const start = launchScript.indexOf('MINT_MODEL_FLAG=()');
      expect(start).toBeGreaterThanOrEqual(0);
      const nodeLineAt = launchScript.indexOf(
        'node "$HARMONY_PLUGIN_DIR/scripts/mint-installation-token.mjs"',
        start,
      );
      expect(nodeLineAt).toBeGreaterThan(start);
      const end = launchScript.indexOf('\n', nodeLineAt);
      expect(end).toBeGreaterThan(nodeLineAt);
      return launchScript.slice(start, end);
    }

    /** Run the extracted block with a fake `node` on PATH that just dumps its own argv (one per
     *  line) to a result file, so this test observes the REAL conditional flag-building logic,
     *  not just the script's text. */
    function runMintBlock(model: string): string[] {
      const dir = mkdtempSync(join(tmpdir(), 'b772-cloud-mint-args-'));
      const fakeBinDir = join(dir, 'bin');
      mkdirSync(fakeBinDir);
      const resultFile = join(dir, 'node-argv');
      writeFileSync(
        join(fakeBinDir, 'node'),
        `#!/usr/bin/env bash\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${resultFile}"\n`,
        { mode: 0o700 },
      );

      const block = extractMintBlock();
      const scriptFile = join(dir, 'harness.sh');
      const harness = [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'HARMONY_PLUGIN_DIR="/fake/plugin"',
        'HOME="/fake/home"',
        'ENV_FILE="/fake/home/.harmony-conductions/B-772/cond-test-1/run.env"',
        'CONDUCTION_ID="cond-test-1"',
        'RUN_CONFIG_JSON="{}"',
        `MODEL="${model}"`,
        block,
        '',
      ].join('\n');
      writeFileSync(scriptFile, harness, { mode: 0o700 });
      execFileSync('bash', [scriptFile], {
        env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` },
      });
      return readFileSync(resultFile, 'utf8').split('\n').filter((l) => l.length > 0);
    }

    it('appends --model "$MODEL" to the mint invocation when MODEL is non-empty', () => {
      const argv = runMintBlock('claude-sonnet-5');
      const modelFlagAt = argv.indexOf('--model');
      expect(modelFlagAt).toBeGreaterThanOrEqual(0);
      expect(argv[modelFlagAt + 1]).toBe('claude-sonnet-5');
      // The pre-existing flags must still be there, untouched.
      expect(argv).toContain('--conduction-id');
      expect(argv).toContain('--run-config');
    });

    it('omits the --model flag entirely from the mint invocation when MODEL is empty', () => {
      const argv = runMintBlock('');
      expect(argv).not.toContain('--model');
      expect(argv).toContain('--conduction-id');
      expect(argv).toContain('--run-config');
    });
  });
});

describe.skipIf(!SUBPROCESS_CAPABLE)('cloud-worker-launch.sh: B-717 item 6 — the mkdir lock RESOLVES the update/execute race', () => {
  const launchScript = readFileSync(cloudLaunchScriptPath, 'utf8');

  it('acquires the lock BEFORE `update` and releases it right after the execution is resolved — not after the build completes', () => {
    const acquireAt = launchScript.indexOf('acquire_lock\n');
    const updateMatch = /^gcloud run jobs update "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    const executeMatch = /^gcloud run jobs execute "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    const resolveCallAt = launchScript.indexOf('EXECUTION_NAME="$(resolve_execution_name');
    const releaseCallAt = launchScript.indexOf('release_lock\n', resolveCallAt);
    const pollLoopAt = launchScript.indexOf('while :; do');

    expect(acquireAt).toBeGreaterThan(0);
    expect(updateMatch).not.toBeNull();
    expect(executeMatch).not.toBeNull();
    expect(resolveCallAt).toBeGreaterThan(0);
    expect(releaseCallAt).toBeGreaterThan(0);
    expect(pollLoopAt).toBeGreaterThan(0);

    expect(updateMatch!.index).toBeGreaterThan(acquireAt); // lock held before update
    expect(executeMatch!.index).toBeGreaterThan(updateMatch!.index); // …and before execute
    expect(resolveCallAt).toBeGreaterThan(executeMatch!.index);
    expect(releaseCallAt).toBeGreaterThan(resolveCallAt); // released once the execution is resolved
    expect(pollLoopAt).toBeGreaterThan(releaseCallAt); // the multi-minute poll runs UNLOCKED
  });

  it('releases via an EXIT trap for crash-safety, in addition to the explicit release call', () => {
    expect(launchScript).toMatch(/trap release_lock EXIT/);
  });

  it('acquisition is a BOUNDED wait that fails loud (treated as dirty) on timeout — no new recovery logic added here', () => {
    const fnAt = launchScript.indexOf('acquire_lock() {');
    expect(fnAt).toBeGreaterThanOrEqual(0);
    const fnBody = launchScript.slice(fnAt, launchScript.indexOf('\n}', fnAt));
    expect(fnBody).toMatch(/LOCK_WAIT_TIMEOUT_S/);
    expect(fnBody).toMatch(/exit 1/);
    expect(fnBody).toMatch(/treating as a dirty exit/);
  });

  it('stamps the lock dir with the holder PID and breaks a stale lock from a dead process', () => {
    const fnAt = launchScript.indexOf('acquire_lock() {');
    const fnBody = launchScript.slice(fnAt, launchScript.indexOf('\n}', fnAt));
    expect(fnBody).toContain('echo $$ > "$LOCK_DIR/pid"');
    expect(fnBody).toMatch(/kill -0 "\$holder_pid"/);
    expect(fnBody).toMatch(/breaking a stale launch lock/);
  });

  it('the lock directory is a SHARED, config-not-constants path (overridable), not per-conduction', () => {
    expect(launchScript).toMatch(/HARMONY_CLOUD_LAUNCH_LOCK_DIR:=/);
    // Not namespaced by {conduction_id}/$CONDUCTION_ID — it must serialize across ALL conductions.
    const lockDirLine = /LOCK_DIR="\$HARMONY_CLOUD_LAUNCH_LOCK_DIR"/.exec(launchScript);
    expect(lockDirLine).not.toBeNull();
  });

  it('never parses `execute`\'s own stdout for the execution name — resolves it via the existing conduction-id label lookup instead', () => {
    const fnAt = launchScript.indexOf('resolve_execution_name() {');
    expect(fnAt).toBeGreaterThanOrEqual(0);
    const fnBody = launchScript.slice(fnAt, launchScript.indexOf('\nEXECUTION_NAME='));
    expect(fnBody).toContain('metadata.labels.conduction-id=$CONDUCTION_ID');
    expect(fnBody).toMatch(/sort-by="~metadata\.creationTimestamp"/); // takes the newest — B-713 retries reuse the label
    expect(fnBody).toMatch(/limit=1/);
  });

  // B-717 revising-building fix: release_lock() must be PID-ownership-guarded — a process that no
  // longer holds the lock (its own explicit release already fired, or it never held it) must not be
  // able to `rm -rf` a lock directory another process has since (re)acquired. A prose-pin grep on the
  // script text cannot catch this class (a previous reviewer note on this ticket, verbatim), so this
  // test EXECUTES the real acquire_lock/release_lock functions, extracted VERBATIM from the live
  // script text (never hand-retyped, same technique as the write_exec_env_file harness above).
  it('release_lock is PID-ownership-guarded: a non-holder release must not remove a lock another process (re)acquired', () => {
    function extractFunctionBody(marker: string): string {
      const fnAt = launchScript.indexOf(marker);
      expect(fnAt).toBeGreaterThanOrEqual(0);
      const closeAt = launchScript.indexOf('\n}', fnAt);
      expect(closeAt).toBeGreaterThan(fnAt);
      return launchScript.slice(fnAt, closeAt + 2);
    }

    const releaseLockFn = extractFunctionBody('release_lock() {');
    const acquireLockFn = extractFunctionBody('acquire_lock() {');

    const dir = mkdtempSync(join(tmpdir(), 'b717-lock-race-'));
    const lockDir = join(dir, 'launch.lock');
    const scriptFile = join(dir, 'harness.sh');
    const resultFile = join(dir, 'result');
    const decoyPid = '999999';

    const harness = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `LOCK_DIR="${lockDir}"`,
      'LOCK_WAIT_TIMEOUT_S=60',
      'LOCK_POLL_S=1',
      releaseLockFn,
      '',
      acquireLockFn,
      '',
      '# 1. Process A (this harness process, PID $$) acquires the lock.',
      'acquire_lock',
      '',
      '# 2. A explicitly releases right after its critical section — matches its own PID stamp.',
      'release_lock',
      'if [ -d "$LOCK_DIR" ]; then',
      `  echo "FAIL: A explicit release left the lock behind" > "${resultFile}"`,
      '  exit 0',
      'fi',
      '',
      '# 3. Process B legitimately acquires the now-free lock. Simulated: bash tests run in one',
      '#    process, so B is honestly faked by stamping the pid file with a PID that is NOT this',
      `#    harness's own $$ (decoy pid ${decoyPid}), the same way acquire_lock itself would stamp it.`,
      'mkdir "$LOCK_DIR"',
      `echo ${decoyPid} > "$LOCK_DIR/pid"`,
      '',
      "# 4. A's EXIT-trap-equivalent release fires again (same $$ as step 2, still not the decoy pid).",
      "#    An ownership-guarded release_lock must leave B's lock untouched.",
      'release_lock',
      '',
      `if [ -d "$LOCK_DIR" ] && [ "$(cat "$LOCK_DIR/pid" 2>/dev/null)" = "${decoyPid}" ]; then`,
      `  echo PASS > "${resultFile}"`,
      'else',
      `  echo "FAIL: a non-holder release_lock call removed B's lock" > "${resultFile}"`,
      'fi',
      '',
    ].join('\n');

    writeFileSync(scriptFile, harness, { mode: 0o700 });
    execFileSync('bash', [scriptFile]);

    expect(readFileSync(resultFile, 'utf8').trim()).toBe('PASS');
  });
});

describe('cloud-worker scripts: config-not-constants (B-711) — no hardcoded live GCP identity', () => {
  const launchScript = readFileSync(cloudLaunchScriptPath, 'utf8');
  const reapScript = readFileSync(cloudReapScriptPath, 'utf8');

  it('project/account/region/job are all overridable env vars with := defaults, on both scripts', () => {
    for (const script of [launchScript, reapScript]) {
      expect(script).toMatch(/CLOUDSDK_CORE_PROJECT:=/);
      expect(script).toMatch(/CLOUDSDK_CORE_ACCOUNT:=/);
      expect(script).toMatch(/HARMONY_CLOUD_RUN_REGION:=/);
      expect(script).toMatch(/HARMONY_CLOUD_RUN_JOB:=/);
    }
  });

  it('the example defaults match the already-completed founder GCP setup (accepted design pt.7)', () => {
    expect(launchScript).toContain('harmony-conductor');
    expect(launchScript).toContain('harmony-daemon@harmony-conductor.iam.gserviceaccount.com');
    expect(launchScript).toContain('us-central1');
  });
});

// B-754 fix (2026-08-03): the execution was firing with NO container args at all, so the container
// entrypoint fell into its no-arg "shell" default and exited 0 having done no work (a live-observed
// silent no-progress park). This describe block pins the `--args` fix at the `execute` call site.

describe('cloud-worker-launch.sh: --args carries the worker invocation (B-754 fix)', () => {
  const launchScript = readFileSync(cloudLaunchScriptPath, 'utf8');

  it('the `execute` call carries an --args= flag whose value invokes headless conduct with the ticket', () => {
    const executeMatch = /^gcloud run jobs execute "\$HARMONY_CLOUD_RUN_JOB"/m.exec(launchScript);
    expect(executeMatch).not.toBeNull();
    const executeAt = executeMatch!.index;
    const executeExitAt = launchScript.indexOf('EXECUTE_SUBMIT_EXIT=$?', executeAt);
    const executeInvocation = launchScript.slice(executeAt, executeExitAt);

    const argsMatch = /--args="([^"]*)"/.exec(executeInvocation);
    expect(argsMatch).not.toBeNull();
    const argsValue = argsMatch![1];
    expect(argsValue).toContain('$TICKET');
    expect(argsValue).toContain('--one-shot');
  });
});

// B-754 fix (2026-08-03): container/provision.sh must fail loud, not silently exit 0 having done
// no work, when it receives NO mode argument AND stdin is not a TTY (the exact shape of a
// mis-provisioned Cloud Run execution before the --args fix above). An explicit `shell` argument,
// or an interactive TTY session with no argument (dogfooding), must still behave as before.

describe('provision.sh: fails loud on no-arg + non-TTY instead of silently defaulting to shell (B-754 fix)', () => {
  const provisionScript = readFileSync(provisionPath, 'utf8');

  it('guards the mode default with a zero-args + non-TTY check BEFORE `MODE="${1:-shell}"`', () => {
    const guardMatch = /\[\s*\$#\s*-eq\s*0\s*\]\s*&&\s*\[\s*!\s*-t\s*0\s*\]/.exec(provisionScript);
    expect(guardMatch).not.toBeNull();
    const guardAt = guardMatch!.index;
    const modeDefaultAt = provisionScript.indexOf('MODE="${1:-shell}"');
    expect(modeDefaultAt).toBeGreaterThan(guardAt);
  });

  it('exits non-zero on that guard clause, rather than always defaulting silently to shell', () => {
    const guardMatch = /\[\s*\$#\s*-eq\s*0\s*\]\s*&&\s*\[\s*!\s*-t\s*0\s*\]/.exec(provisionScript);
    expect(guardMatch).not.toBeNull();
    const guardAt = guardMatch!.index;
    const modeDefaultAt = provisionScript.indexOf('MODE="${1:-shell}"');
    const guardBlock = provisionScript.slice(guardAt, modeDefaultAt);
    expect(guardBlock).toMatch(/exit 1/);
  });
});

// ------------------------------------------------------------------------------------------------
// B-726: container layout mirror (a/a1) — entrypoint.sh clones the meta-repo FIRST, then web+plugin
// INSIDE it, so all three CLAUDE.md levels load exactly as an interactive session's file-ancestry
// discovery would. provision.sh's PLUGIN_DIR/WORKDIR follow suit.

const entrypointPath = fileURLToPath(new URL('../../container/entrypoint.sh', import.meta.url));

describe.skipIf(!SUBPROCESS_CAPABLE)('entrypoint.sh: nested workspace-mirror clone layout (B-726 (a))', () => {
  const script = readFileSync(entrypointPath, 'utf8');

  it('clones harmony-workspace BEFORE web and plugin', () => {
    const workspaceAt = script.indexOf('clone "$WORKSPACE_REPO"');
    const webAt = script.indexOf('clone "$WEB_REPO"');
    const pluginAt = script.indexOf('clone "$PLUGIN_REPO"');
    expect(workspaceAt).toBeGreaterThan(0);
    expect(webAt).toBeGreaterThan(workspaceAt);
    expect(pluginAt).toBeGreaterThan(workspaceAt);
  });

  it('clones web and plugin INSIDE the workspace checkout, not as siblings', () => {
    expect(script).toMatch(/clone\s+"\$WEB_REPO"\s+"\$WEB_REF"\s+\/workspace\/workspace\/web/);
    expect(script).toMatch(/clone\s+"\$PLUGIN_REPO"\s+"\$PLUGIN_REF"\s+\/workspace\/workspace\/plugin/);
  });

  it('derives PLUGIN_REF from HARMONY_PLUGIN_POSTURE (B-803/B-814), stripping the ack: prefix via the shared plugin_ref_from_posture() helper, and exports it so the exec\'d provision.sh inherits it', () => {
    // B-814: this used to be two flat top-level lines; it is now the shared plugin_ref_from_posture()
    // helper (also used by the repos[] branch's is_plugin entry, see below) called from the fallback.
    expect(script).toMatch(/^plugin_ref_from_posture\(\) \{$/m);
    // B-1222: production is the default; explicit acknowledged staging remains supported.
    expect(script).toMatch(/local posture="\$\{HARMONY_PLUGIN_POSTURE:-prod\}"/);
    expect(script).toMatch(/printf '%s' "\$\{posture#ack:\}"/);
    expect(script).toMatch(/^export PLUGIN_REF="\$\(plugin_ref_from_posture\)"$/m);
  });

  it('executes the entrypoint ref selector with unset and explicit staging postures', () => {
    const start = script.indexOf('plugin_ref_from_posture() {');
    const end = script.indexOf('\n}', start);
    const fn = script.slice(start, end + 2);
    const env = { ...process.env };
    delete env.HARMONY_PLUGIN_POSTURE;
    expect(execFileSync('bash', ['-c', fn + '\nplugin_ref_from_posture'], { env, encoding: 'utf8' })).toBe('prod');
    expect(execFileSync('bash', ['-c', fn + '\nplugin_ref_from_posture'], { env: { ...env, HARMONY_PLUGIN_POSTURE: 'ack:staging' }, encoding: 'utf8' })).toBe('staging');
  });

  it('hands off to provision.sh at its new nested location', () => {
    expect(script).toContain('exec /workspace/workspace/plugin/container/provision.sh "$@"');
  });
});

// ------------------------------------------------------------------------------------------------
// B-814: a deployment declares its own `repos` list — entrypoint.sh iterates HARMONY_REPOS_JSON
// (base64-encoded JSON, see scripts/mint-installation-token.mjs / container/cloud-worker-launch.sh
// for why base64) instead of the fixed three-slot WEB_REPO/PLUGIN_REPO/WORKSPACE_REPO clone, when
// that var is set and non-empty. Absent it, AC3 requires byte-for-byte unchanged fallback behavior.
//
// These tests EXECUTE entrypoint.sh for real (bash + jq + base64, all present in the CI image and
// this dev environment) with a fake `git` on PATH that logs every invocation instead of touching the
// network, and with the two `exec .../provision.sh` hand-off lines replaced by an observable
// `echo EXEC_TARGET=...` marker — so the harness never actually execs a real provision.sh (which,
// for the fallback branch's hardcoded absolute /workspace/workspace path, could otherwise
// accidentally touch this very checkout depending on where it happens to be cloned).

/** entrypoint.sh with both `exec .../provision.sh "$@"` hand-offs replaced by an observable marker,
 *  and (for the AC3 fallback test only) the hardcoded `/workspace/workspace` prefix substituted for
 *  an isolated tmpdir so the harness never touches this checkout's own real directory tree. */
function buildRunnableEntrypoint(script: string, workspaceRoot?: string): string {
  let out = workspaceRoot ? script.split('/workspace/workspace').join(workspaceRoot) : script;
  out = out.replace(
    'exec "$PLUGIN_DIR/container/provision.sh" "$@"',
    // `; exit 0` is load-bearing (B-814 CI fix): unlike a real `exec`, this echo does NOT terminate
    // the process, so without an explicit exit the script would fall through past the enclosing `fi`
    // into the fallback three-slot clone below — which clones into the HARDCODED /workspace/workspace
    // path for these tests (no workspaceRoot substitution). That silently no-ops wherever a real
    // /workspace/workspace checkout already exists (e.g. this dev container) but fails hard on a
    // runner where it doesn't (mkdir -p under an unwritable /workspace — the CI-only failure this
    // comment fixes).
    'echo "EXEC_TARGET=$PLUGIN_DIR/container/provision.sh $*"; exit 0',
  );
  const fallbackTarget = `exec ${workspaceRoot ?? '/workspace/workspace'}/plugin/container/provision.sh "$@"`;
  expect(out).toContain(fallbackTarget); // fails loudly if the literal line ever drifts
  out = out.replace(fallbackTarget, 'echo "EXEC_TARGET=FALLBACK $*"; exit 0');
  return out;
}

interface EntrypointResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  gitCalls: string[];
}

function runEntrypoint(
  env: NodeJS.ProcessEnv,
  opts: { args?: string[]; workspaceRoot?: string } = {},
): EntrypointResult {
  const script = readFileSync(entrypointPath, 'utf8');
  const runnable = buildRunnableEntrypoint(script, opts.workspaceRoot);

  const dir = mkdtempSync(join(tmpdir(), 'b814-entrypoint-'));
  const scriptFile = join(dir, 'entrypoint-test.sh');
  writeFileSync(scriptFile, runnable, { mode: 0o700 });

  const binDir = join(dir, 'bin');
  mkdirSync(binDir);
  const gitCallLog = join(dir, 'git-calls.log');
  writeFileSync(gitCallLog, '');
  writeFileSync(
    join(binDir, 'git'),
    [
      '#!/bin/sh',
      'echo "$*" >> "$GIT_CALL_LOG"',
      'if [ "$1" = "clone" ]; then',
      '  shift; shift; ref="$1"; shift; url="$1"; shift; dst="$1"',
      '  mkdir -p "$dst/.git"',
      'fi',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );

  // B-929: this harness spreads process.env, which leaks the AMBIENT deployment's own
  // HARMONY_REPOS_JSON / HARMONY_PLUGIN_POSTURE into the script under test whenever the suite runs
  // INSIDE a Harmony worker container — which it does, that being how this repo builds itself. The
  // AC3 cases below assert the fallback taken when those vars are ABSENT, so a leaked
  // HARMONY_REPOS_JSON silently routed them down the repos[] branch instead (2 failures, seen live
  // on a worker leg; CI never showed it because a GitHub runner has neither var). Scrub both here
  // and let each test's own `env` put back whatever it actually means to set.
  const ambient = { ...process.env };
  delete ambient.HARMONY_REPOS_JSON;
  delete ambient.HARMONY_PLUGIN_POSTURE;

  let stdout: string;
  let stderr = '';
  let exitCode = 0;
  try {
    stdout = execFileSync('bash', [scriptFile, ...(opts.args ?? ['shell'])], {
      env: { ...ambient, ...env, PATH: `${binDir}:${process.env.PATH}`, GIT_CALL_LOG: gitCallLog },
      encoding: 'utf8',
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number | null };
    stdout = e.stdout ?? '';
    stderr = e.stderr ?? '';
    exitCode = e.status ?? 1;
  }
  const gitCalls = readFileSync(gitCallLog, 'utf8').split('\n').filter(Boolean);
  return { stdout, stderr, exitCode, gitCalls };
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

describe.skipIf(!SUBPROCESS_CAPABLE)('entrypoint.sh: repos[] clone iteration (B-814)', () => {
  it('AC1: a SINGLE-entry repos list with is_plugin:true clones it and hands off to ITS OWN path — no source edit needed (e.g. Team Health)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b814-ac1-'));
    const pluginPath = join(dir, 'team-health');
    const repos = [{ url: 'https://github.com/example/team-health.git', path: pluginPath, is_plugin: true }];

    const result = runEntrypoint({
      GIT_TOKEN: 'dummy',
      HARMONY_PLUGIN_POSTURE: 'main',
      HARMONY_REPOS_JSON: b64(repos),
    });

    expect(result.exitCode).toBe(0);
    expect(result.gitCalls).toEqual([
      `clone --branch main https://github.com/example/team-health.git ${pluginPath}`,
    ]);
    expect(result.stdout).toContain(`EXEC_TARGET=${pluginPath}/container/provision.sh shell`);
  });

  it('clones the meta_repo_role entry FIRST, then every other entry at its own configured ref — EXCEPT the is_plugin entry, where HARMONY_PLUGIN_POSTURE always wins over that entry\'s own ref', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b814-meta-'));
    const workspacePath = join(dir, 'workspace');
    const webPath = join(dir, 'workspace', 'web');
    const pluginPath = join(dir, 'workspace', 'plugin');
    const repos = [
      { url: 'https://github.com/ycomplex/harmony-workspace.git', path: workspacePath, meta_repo_role: true },
      { url: 'https://github.com/ycomplex/harmony-web.git', path: webPath, ref: 'web-feature-branch' },
      { url: 'https://github.com/ycomplex/harmony-plugin.git', path: pluginPath, is_plugin: true, ref: 'should-be-ignored' },
    ];

    const result = runEntrypoint({
      GIT_TOKEN: 'dummy',
      HARMONY_PLUGIN_POSTURE: 'ack:my-feature-branch',
      HARMONY_REPOS_JSON: b64(repos),
    });

    expect(result.exitCode).toBe(0);
    expect(result.gitCalls).toEqual([
      `clone --branch main https://github.com/ycomplex/harmony-workspace.git ${workspacePath}`,
      `clone --branch web-feature-branch https://github.com/ycomplex/harmony-web.git ${webPath}`,
      `clone --branch my-feature-branch https://github.com/ycomplex/harmony-plugin.git ${pluginPath}`,
    ]);
    expect(result.stdout).toContain(`EXEC_TARGET=${pluginPath}/container/provision.sh shell`);
  });

  it('aborts with a clear message when HARMONY_REPOS_JSON decodes to an empty array', () => {
    const result = runEntrypoint({ GIT_TOKEN: 'dummy', HARMONY_REPOS_JSON: b64([]) });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/did not decode to a non-empty JSON array/);
    expect(result.gitCalls).toEqual([]);
  });

  it('aborts with a clear message when HARMONY_REPOS_JSON is not valid base64/JSON', () => {
    const result = runEntrypoint({ GIT_TOKEN: 'dummy', HARMONY_REPOS_JSON: 'not-valid-base64-or-json!!!' });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/did not decode to a non-empty JSON array/);
  });

  it('aborts with a clear message when no entry sets is_plugin:true — provisioning is plugin code, there is no plugin-less route', () => {
    const repos = [{ url: 'https://github.com/x/y.git', path: '/tmp/does-not-matter' }];
    const result = runEntrypoint({ GIT_TOKEN: 'dummy', HARMONY_REPOS_JSON: b64(repos) });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/no repos\[\] entry has is_plugin:true/);
    expect(result.gitCalls).toEqual([]);
  });

  it('a non-plugin entry with no ref defaults to "main", same as the fallback WEB_REF/WORKSPACE_REF default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b814-default-ref-'));
    const siblingPath = join(dir, 'sibling');
    const pluginPath = join(dir, 'plugin');
    const repos = [
      { url: 'https://github.com/x/sibling.git', path: siblingPath },
      { url: 'https://github.com/x/plugin.git', path: pluginPath, is_plugin: true },
    ];

    const result = runEntrypoint({
      GIT_TOKEN: 'dummy',
      HARMONY_PLUGIN_POSTURE: 'prod',
      HARMONY_REPOS_JSON: b64(repos),
    });

    expect(result.exitCode).toBe(0);
    expect(result.gitCalls).toEqual([
      `clone --branch main https://github.com/x/sibling.git ${siblingPath}`,
      `clone --branch prod https://github.com/x/plugin.git ${pluginPath}`,
    ]);
  });
});

// B-869/B-826: the repos[] clone loop's delimiter is expressed TWICE, independently, in two
// different notations that must agree byte-for-byte -- jq's join() string escape on the
// producing side, and bash's IFS ANSI-C quoting on the consuming `read` side. Nothing type-checks
// that agreement; only running them together does. This block's whole purpose is to catch exactly
// that drift (the B-826 fold: an EARLIER version of this delimiter was ASCII 0x01, which collides
// with bash <4's internal CTLESC quote-removal marker on stock macOS bash 3.2 -- see
// entrypoint.sh's own comment on the `while IFS=...` line). Both notations are extracted VERBATIM
// from the real file below, never hand-retyped, so an edit to either side alone -- without the
// other -- fails THIS test, not just a downstream one.
describe.skipIf(!SUBPROCESS_CAPABLE)('entrypoint.sh: B-869/B-826 repos[] delimiter -- jq join and bash IFS read must agree', () => {
  const entrypointScriptForDelimiter = readFileSync(entrypointPath, 'utf8');

  function extractIfsAssignment(): string {
    const m = /while IFS=(\$'[^']*') read -r url ref path is_plugin_flag meta_flag; do/.exec(
      entrypointScriptForDelimiter,
    );
    expect(m).not.toBeNull();
    return m![1];
  }

  function extractJqPipeline(): string {
    const m = /done < <\((.+)\)$/m.exec(entrypointScriptForDelimiter);
    expect(m).not.toBeNull();
    return m![1];
  }

  function runJoinReadRoundtrip(ifsAssignment: string, jqPipeline: string, reposJson: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'b869-delim-'));
    const scriptFile = join(dir, 'roundtrip.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'repos_json="$1"',
        `while IFS=${ifsAssignment} read -r url ref path is_plugin_flag meta_flag; do`,
        '  printf "URL=[%s] REF=[%s] PATH=[%s] PLUGIN=[%s] META=[%s]\\n" "$url" "$ref" "$path" "$is_plugin_flag" "$meta_flag"',
        `done < <(${jqPipeline})`,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    return execFileSync('bash', [scriptFile, reposJson], { encoding: 'utf8' });
  }

  it('an EMPTY middle field (ref) lands in the correct slot -- proves the two delimiter notations are the SAME byte, not just each individually well-formed', () => {
    const ifsAssignment = extractIfsAssignment();
    const jqPipeline = extractJqPipeline();
    const reposEntry = {
      url: 'https://github.com/example/repo.git',
      ref: '',
      path: '/tmp/repo',
      is_plugin: false,
      meta_repo_role: false,
    };
    const reposJson = JSON.stringify([reposEntry]);

    const stdout = runJoinReadRoundtrip(ifsAssignment, jqPipeline, reposJson);

    expect(stdout).toBe(
      'URL=[https://github.com/example/repo.git] REF=[] PATH=[/tmp/repo] PLUGIN=[false] META=[false]\n',
    );
  });

  // B-826: this is the ACTUAL live verification the fix exists to satisfy -- the historical bug
  // (bash <4's internal 0x01/CTLESC quote-removal marker corrupting an IFS split on that same
  // byte) is specific to bash BEFORE 4.0, so it can only be genuinely reproduced/disproven on a
  // real bash <4 interpreter (e.g. stock macOS's bash 3.2). No such interpreter was available in
  // the sandbox this test was authored in (checked via BASH_VERSION above) -- rather than claim
  // proof this fix carries into bash <4 without ever running on one, this case honestly SKIPS
  // there, following the same it.skipIf(!CLAUDE_CLI_AVAILABLE) precedent used elsewhere in this
  // file for a live-environment-only check. Wherever this DOES run on a real bash <4, it is the
  // genuine B-826 regression proof; everywhere else it is a declared, attributed skip, never a
  // silent pass standing in for one.
  it.skipIf(!BASH_LT_4)('on a REAL bash <4 interpreter (e.g. macOS system bash 3.2), the same join/read round-trip still lands the empty middle field correctly -- proves the 0x1f byte choice actually avoids the CTLESC collision 0x01 had', () => {
    const ifsAssignment = extractIfsAssignment();
    const jqPipeline = extractJqPipeline();
    const reposJson = JSON.stringify([
      {
        url: 'https://github.com/example/repo.git',
        ref: '',
        path: '/tmp/repo',
        is_plugin: false,
        meta_repo_role: false,
      },
    ]);

    const stdout = runJoinReadRoundtrip(ifsAssignment, jqPipeline, reposJson);

    expect(stdout).toBe(
      'URL=[https://github.com/example/repo.git] REF=[] PATH=[/tmp/repo] PLUGIN=[false] META=[false]\n',
    );
  });
});

describe.skipIf(!SUBPROCESS_CAPABLE)('entrypoint.sh: AC3 — HARMONY_REPOS_JSON absent/empty falls back byte-for-byte to the three-slot clone', () => {
  it('clones WORKSPACE_REPO, then WEB_REPO, then PLUGIN_REPO at the same relative layout as before B-814, with no HARMONY_REPOS_JSON set at all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b814-ac3-'));

    const result = runEntrypoint(
      { GIT_TOKEN: 'dummy', HARMONY_PLUGIN_POSTURE: 'ack:my-branch' },
      { workspaceRoot: dir },
    );

    expect(result.exitCode).toBe(0);
    expect(result.gitCalls).toEqual([
      `clone --branch main https://github.com/ycomplex/harmony-workspace.git ${dir}`,
      `clone --branch main https://github.com/ycomplex/harmony-web.git ${dir}/web`,
      `clone --branch my-branch https://github.com/ycomplex/harmony-plugin.git ${dir}/plugin`,
    ]);
    expect(result.stdout).toContain('EXEC_TARGET=FALLBACK shell');
  });

  it('respects WEB_REPO/PLUGIN_REPO/WORKSPACE_REPO/WEB_REF/WORKSPACE_REF overrides exactly as before, when set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b814-ac3-override-'));

    const result = runEntrypoint(
      {
        GIT_TOKEN: 'dummy',
        WEB_REPO: 'https://github.com/acme/web-fork.git',
        WEB_REF: 'v2',
        WORKSPACE_REPO: 'https://github.com/acme/workspace-fork.git',
        WORKSPACE_REF: 'v3',
        HARMONY_PLUGIN_POSTURE: 'prod',
      },
      { workspaceRoot: dir },
    );

    expect(result.exitCode).toBe(0);
    expect(result.gitCalls).toEqual([
      `clone --branch v3 https://github.com/acme/workspace-fork.git ${dir}`,
      `clone --branch v2 https://github.com/acme/web-fork.git ${dir}/web`,
      `clone --branch prod https://github.com/ycomplex/harmony-plugin.git ${dir}/plugin`,
    ]);
  });
});

describe('provision.sh: PLUGIN_DIR/WORKDIR follow the nested layout (B-726 (a))', () => {
  const script = readFileSync(provisionPath, 'utf8');

  it('PLUGIN_DIR points inside the workspace checkout', () => {
    // B-1478: a release leg's entrypoint names the release dir; every clone leg keeps the nested default.
    expect(script).toContain('PLUGIN_DIR="${HARMONY_PLUGIN_DIR:-/workspace/workspace/plugin}"');
  });

  it('WORKDIR defaults inside the workspace checkout', () => {
    expect(script).toContain('WORKDIR="${HARMONY_WORKDIR:-/workspace/workspace}"');
  });

  it('locally excludes .claude/ in the workspace clone without touching the committed .gitignore', () => {
    expect(script).toContain('.git/info/exclude');
    expect(script).toMatch(/echo\s+'\.claude\/'\s*>>/);
  });
});

// B-726 (d) / B-803: ref/target fidelity — a headless worker must not run a plugin ref ahead of a
// `prod` board target unless the founder has explicitly ack'd that posture, now expressed as ONE
// var (HARMONY_PLUGIN_POSTURE: prod | ack:<ref> | bare <ref>) instead of the old PLUGIN_REF +
// HARMONY_ACK_PLUGIN_AHEAD_OF_PROD pair.

describe('provision.sh: HARMONY_PLUGIN_POSTURE parsing + ref/target fidelity fail-closed check (B-726 (d), re-keyed onto ONE var by B-803)', () => {
  const script = readFileSync(provisionPath, 'utf8');

  it('parses HARMONY_PLUGIN_POSTURE into {ref, acked} ONCE, via a case statement on the ack: prefix', () => {
    expect(script).toContain('PLUGIN_POSTURE="${HARMONY_PLUGIN_POSTURE:-prod}"');
    expect(script).toMatch(/case "\$PLUGIN_POSTURE" in/);
    expect(script).toMatch(/ack:\*\)/);
    expect(script).toMatch(/PLUGIN_REF="\$\{PLUGIN_POSTURE#ack:\}"/);
    expect(script).toMatch(/AHEAD_OF_PROD_ACKED=1/);
    expect(script).toMatch(/AHEAD_OF_PROD_ACKED=0/);
  });

  it('the old two-var pair no longer has a live USAGE (env read) — only prose may still mention the name for historical context', () => {
    expect(script).not.toMatch(/\$\{HARMONY_ACK_PLUGIN_AHEAD_OF_PROD:?-?\}/); // no live ${...} read anywhere
    expect(script).not.toMatch(/PLUGIN_REF="\$\{PLUGIN_REF:-main\}"/); // the old bare-env-read form
  });

  it('fails closed on prod target + non-prod PLUGIN_REF, scoped to headless mode only', () => {
    const shellAt = script.indexOf('shell)');
    const headlessAt = script.indexOf('headless)');
    expect(shellAt).toBeGreaterThan(0);
    expect(headlessAt).toBeGreaterThan(shellAt);
    const guardAt = script.indexOf('AHEAD_OF_PROD_ACKED', headlessAt);
    expect(guardAt).toBeGreaterThan(headlessAt);
    // The headless-scoped fail-closed guard must not already appear inside the shell branch (the
    // posture PARSING above is shared/unconditional — it's the ENFORCEMENT that is headless-only).
    const shellBranch = script.slice(shellAt, headlessAt);
    expect(shellBranch).not.toMatch(/if \[ "\$ACTUAL_TARGET" = "prod" \] && \[ "\$PLUGIN_REF" != "prod" \]/);
  });

  it('the fail-closed branch actually exits non-zero', () => {
    const guardMatch =
      /if \[ "\$ACTUAL_TARGET" = "prod" \] && \[ "\$PLUGIN_REF" != "prod" \] && \[ "\$AHEAD_OF_PROD_ACKED" != "1" \]; then([\s\S]*?)\n {4}fi/.exec(
        script,
      );
    expect(guardMatch).not.toBeNull();
    expect(guardMatch![1]).toMatch(/exit 1/);
  });

  it('echoes the ack unconditionally in the environment-confirm banner when active', () => {
    expect(script).toMatch(/echo\s+"Environment confirmed:[^"]*\$AHEAD_OF_PROD_ACK"/);
    expect(script).toContain('plugin_ref=$PLUGIN_REF');
  });

  it('the banner-active condition and the fail-closed guard key on the SAME derived AHEAD_OF_PROD_ACKED, not two separate env reads', () => {
    const bannerGuard =
      /if \[ "\$ACTUAL_TARGET" = "prod" \] && \[ "\$PLUGIN_REF" != "prod" \] && \[ "\$AHEAD_OF_PROD_ACKED" = "1" \]; then/;
    expect(script).toMatch(bannerGuard);
  });
});

describe.skipIf(!SUBPROCESS_CAPABLE)('provision.sh: EXECUTED HARMONY_PLUGIN_POSTURE parsing (B-803 — prose-pinned regex alone is not trusted for parsing logic)', () => {
  const script = readFileSync(provisionPath, 'utf8');

  /** Extract the real parsing block (assignment through the closing `esac`), verbatim. */
  function extractParsingBlock(): string {
    const at = script.indexOf('PLUGIN_POSTURE="${HARMONY_PLUGIN_POSTURE:-prod}"');
    expect(at).toBeGreaterThanOrEqual(0);
    const end = script.indexOf('esac', at);
    expect(end).toBeGreaterThan(at);
    return script.slice(at, end + 'esac'.length);
  }

  function runParse(postureEnv: string | undefined): { ref: string; acked: string } {
    const dir = mkdtempSync(join(tmpdir(), 'b803-posture-parse-'));
    const scriptFile = join(dir, 'harness.sh');
    const resultFile = join(dir, 'result');
    const block = extractParsingBlock();
    const harness = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      block,
      `printf '%s %s' "$PLUGIN_REF" "$AHEAD_OF_PROD_ACKED" > "${resultFile}"`,
      '',
    ].join('\n');
    writeFileSync(scriptFile, harness, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (postureEnv === undefined) {
      delete env.HARMONY_PLUGIN_POSTURE;
    } else {
      env.HARMONY_PLUGIN_POSTURE = postureEnv;
    }
    execFileSync('bash', [scriptFile], { env });
    const [ref, acked] = readFileSync(resultFile, 'utf8').split(' ');
    return { ref, acked };
  }

  it('"prod" resolves to ref=prod, unacknowledged', () => {
    expect(runParse('prod')).toEqual({ ref: 'prod', acked: '0' });
  });

  it('"ack:main" resolves to ref=main, acknowledged', () => {
    expect(runParse('ack:main')).toEqual({ ref: 'main', acked: '1' });
  });

  it('a bare "main" (no ack: prefix) resolves to ref=main, UNacknowledged', () => {
    expect(runParse('main')).toEqual({ ref: 'main', acked: '0' });
  });

  it('unset HARMONY_PLUGIN_POSTURE defaults to production (B-1222)', () => {
    expect(runParse(undefined)).toEqual({ ref: 'prod', acked: '0' });
  });

  // B-1007: the new default ref, in both postures.
  it('a bare "staging" resolves to ref=staging, UNacknowledged', () => {
    expect(runParse('staging')).toEqual({ ref: 'staging', acked: '0' });
  });

  it('"ack:staging" resolves to ref=staging, acknowledged (the rename of a deployment\'s old ack:main)', () => {
    expect(runParse('ack:staging')).toEqual({ ref: 'staging', acked: '1' });
  });
});

// ------------------------------------------------------------------------------------------------
// B-1222: production is now the unset default. The ahead-of-prod guard still
// rejects explicit unacknowledged non-prod refs and accepts acknowledged staging.
describe.skipIf(!SUBPROCESS_CAPABLE)('provision.sh: B-383 ahead-of-prod guard with the production default (EXECUTED)', () => {
  const script = readFileSync(provisionPath, 'utf8');

  /** The posture PARSING block (assignment through its closing `esac`), verbatim. */
  function parsingBlock(): string {
    const at = script.indexOf('PLUGIN_POSTURE="${HARMONY_PLUGIN_POSTURE:-prod}"');
    expect(at).toBeGreaterThanOrEqual(0);
    const end = script.indexOf('esac', at);
    expect(end).toBeGreaterThan(at);
    return script.slice(at, end + 'esac'.length);
  }

  /** The headless-scoped fail-closed guard itself, verbatim. */
  function guardBlock(): string {
    const m =
      /if \[ "\$ACTUAL_TARGET" = "prod" \] && \[ "\$PLUGIN_REF" != "prod" \] && \[ "\$AHEAD_OF_PROD_ACKED" != "1" \]; then[\s\S]*?\n {4}fi/.exec(
        script,
      );
    expect(m).not.toBeNull();
    return m![0];
  }

  /** Run parsing + guard for one (target, posture) pair. Returns the exit code and stderr. */
  function runGuard(target: string, posture: string | undefined): { code: number; stderr: string } {
    const dir = mkdtempSync(join(tmpdir(), 'b1007-ahead-of-prod-'));
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `ACTUAL_TARGET="${target}"`,
        parsingBlock(),
        guardBlock(),
        'echo REACHED-THE-RUN',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (posture === undefined) delete env.HARMONY_PLUGIN_POSTURE;
    else env.HARMONY_PLUGIN_POSTURE = posture;
    try {
      execFileSync('bash', [scriptFile], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, stderr: '' };
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      return { code: e.status ?? -1, stderr: e.stderr ?? '' };
    }
  }

  it('prod target + unset posture uses production without an acknowledgment', () => {
    expect(runGuard('prod', undefined).code).toBe(0);
  });

  it('prod target + a bare "staging" (unacked) still REFUSES', () => {
    expect(runGuard('prod', 'staging').code).toBe(1);
  });

  it('prod target + a bare "main" (unacked) still REFUSES, exactly as before', () => {
    expect(runGuard('prod', 'main').code).toBe(1);
  });

  it('prod target + "ack:staging" passes — the explicit ack is the ONLY bypass, and it is the rename of the old ack:main', () => {
    expect(runGuard('prod', 'ack:staging').code).toBe(0);
    expect(runGuard('prod', 'ack:main').code).toBe(0);
  });

  it('prod target + "prod" passes (no ack needed — the ref is not ahead of the board)', () => {
    expect(runGuard('prod', 'prod').code).toBe(0);
  });

  it('a non-prod target is unaffected: the new default posture runs freely against staging', () => {
    expect(runGuard('staging', undefined).code).toBe(0);
  });
});

describe('provision.sh headless branch: background-wait ceiling lifted (B-825)', () => {
  it('exports CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 inside the headless) branch, before the first claude invocation', () => {
    const script = readFileSync(provisionPath, 'utf8');
    const caseBlock = /^\s*headless\)\s*$([\s\S]*?)^\s*;;\s*$/m.exec(script);
    expect(caseBlock).not.toBeNull();
    const block = caseBlock![1];
    const exportIdx = block.indexOf('export CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0');
    // B-772 round 2: the bounded model-switch loop converted both `exec claude` invocations to
    // plain `_b772_run` calls (see provision.sh's own header comment on the exec -> plain-call
    // conversion). B-1077: they now launch the adapter-built command (`_b772_run "${AGENT_ARGV[@]}"`)
    // — the FIRST real agent invocation site is still inside the loop.
    const claudeIdx = block.search(/^\s*_b772_run "\$\{AGENT_ARGV\[@\]\}"/m);
    expect(claudeIdx).toBeGreaterThan(-1); // the guard's anchor must still exist
    expect(exportIdx).toBeGreaterThan(-1); // the ceiling lift must be present
    expect(exportIdx).toBeLessThan(claudeIdx); // and must precede it so the env reaches claude
  });
});

// ------------------------------------------------------------------------------------------------
// B-788: cloud worker transcript persistence — the accepted-design fallback (per-execution GCS
// mount-sub-path overriding may not be feasible on Cloud Run, so a HOST step mounts a GCS bucket
// ONCE, statically, at a fixed root, and entrypoint.sh's own fallback block symlinks the
// per-conduction subtree onto the fixed absolute paths this codebase already reads/writes). The
// entrypoint.sh block is EXECUTED here (not merely prose-pinned), matching this file's own
// convention for exit-code/behavior-shaped logic (see write_exec_env_file()/release_lock() above).

describe('cloud-worker-launch.sh: B-788 transcript-mount-root knob + unconditional forward', () => {
  const script = readFileSync(cloudLaunchScriptPath, 'utf8');

  it('declares HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT with a := overridable default', () => {
    expect(script).toMatch(/HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT:=\/mnt\/harmony-transcripts/);
  });

  it("write_exec_env_file() UNCONDITIONALLY forwards it as HARMONY_TRANSCRIPT_MOUNT_ROOT (unlike HARMONY_PLUGIN_POSTURE/HARMONY_REPOS_JSON, which forward only when set)", () => {
    const fnAt = script.indexOf('write_exec_env_file() {');
    expect(fnAt).toBeGreaterThanOrEqual(0);
    const fnBody = script.slice(fnAt, script.indexOf('\n}', fnAt));

    // Unconditional: the printf sits at the block's BASE indentation (6 spaces), the same level as
    // the unconditional CONDUCTION_ID/TICKET/GIT_TOKEN lines above it — NOT nested one level deeper
    // (8 spaces) the way the conditionally-forwarded HARMONY_PLUGIN_POSTURE/HARMONY_REPOS_JSON
    // printfs are, inside their own `if [ -n ... ]; then` guards.
    const forwardLine =
      /^ {6}printf 'HARMONY_TRANSCRIPT_MOUNT_ROOT: "%s"\\n' "\$HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT"$/m;
    expect(fnBody).toMatch(forwardLine);

    // Guard the guard: confirm the CONDITIONAL forwards really are indented one level deeper, so
    // this indentation-based distinction is actually meaningful in this script.
    expect(fnBody).toMatch(/^ {8}printf 'HARMONY_PLUGIN_POSTURE: "%s"\\n' "\$HARMONY_PLUGIN_POSTURE"$/m);
    expect(fnBody).toMatch(/^ {8}printf 'HARMONY_REPOS_JSON: "%s"\\n' "\$_b814_repos_json_b64"$/m);
  });

  it('cross-references entrypoint.sh (the consumer) and the fixed path scheme at both the knob declaration and the forward site', () => {
    const knobAt = script.indexOf('HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT:=');
    const knobComment = script.slice(Math.max(0, knobAt - 900), knobAt);
    expect(knobComment).toContain('B-788');
    expect(knobComment).toMatch(/entrypoint\.sh/);

    const fnAt = script.indexOf('write_exec_env_file() {');
    const fnBody = script.slice(fnAt, script.indexOf('\n}', fnAt));
    const forwardAt = fnBody.indexOf('HARMONY_TRANSCRIPT_MOUNT_ROOT: "%s"');
    const forwardComment = fnBody.slice(Math.max(0, forwardAt - 600), forwardAt);
    expect(forwardComment).toContain('B-788');
    expect(forwardComment).toMatch(/HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT/);
  });
});

describe.skipIf(!SUBPROCESS_CAPABLE)('entrypoint.sh: B-788 EXECUTED transcript-mount symlink fallback', () => {
  const entrypointScript = readFileSync(entrypointPath, 'utf8');

  /** Extract the `if [ -n "${HARMONY_TRANSCRIPT_MOUNT_ROOT:-}" ]; then ... fi` block verbatim. */
  function extractTranscriptBlock(): string {
    const at = entrypointScript.indexOf('if [ -n "${HARMONY_TRANSCRIPT_MOUNT_ROOT:-}" ]; then');
    expect(at).toBeGreaterThanOrEqual(0);
    const end = entrypointScript.indexOf('\nfi', at);
    expect(end).toBeGreaterThan(at);
    return entrypointScript.slice(at, end + '\nfi'.length);
  }

  function runTranscriptBlock(env: NodeJS.ProcessEnv): { status: number | null; stderr: string; home: string } {
    const dir = mkdtempSync(join(tmpdir(), 'b788-entrypoint-transcript-'));
    const homeDir = join(dir, 'home');
    mkdirSync(homeDir);
    // Mirror the Dockerfile: pre-create the two mount targets as real, worker-owned directories.
    mkdirSync(join(homeDir, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(homeDir, '.claude', 'logs'), { recursive: true });

    const block = extractTranscriptBlock();
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      ['#!/usr/bin/env bash', 'set -euo pipefail', block, ''].join('\n'),
      { mode: 0o700 },
    );

    try {
      execFileSync('bash', [scriptFile], { env: { ...env, HOME: homeDir, PATH: process.env.PATH } });
      return { status: 0, stderr: '', home: homeDir };
    } catch (err) {
      const e = err as { status: number | null; stderr?: Buffer | string };
      return { status: e.status, stderr: (e.stderr ?? '').toString(), home: homeDir };
    }
  }

  it('when HARMONY_TRANSCRIPT_MOUNT_ROOT/CONDUCTION_ID/TICKET are all set, symlinks $HOME/.claude/{projects,logs} onto <root>/<ticket>/<conduction_id>/{projects,logs}, and those targets exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b788-mount-root-'));
    const mountRoot = join(dir, 'gcs-mount');

    const result = runTranscriptBlock({
      HARMONY_TRANSCRIPT_MOUNT_ROOT: mountRoot,
      CONDUCTION_ID: 'cond-b788-1',
      TICKET: 'B-788',
    });
    expect(result.status).toBe(0);

    const projectsLink = join(result.home, '.claude', 'projects');
    const logsLink = join(result.home, '.claude', 'logs');
    const expectedProjectsTarget = join(mountRoot, 'B-788', 'cond-b788-1', 'projects');
    const expectedLogsTarget = join(mountRoot, 'B-788', 'cond-b788-1', 'logs');

    expect(lstatSync(projectsLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(logsLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(projectsLink)).toBe(expectedProjectsTarget);
    expect(readlinkSync(logsLink)).toBe(expectedLogsTarget);
    expect(existsSync(expectedProjectsTarget)).toBe(true);
    expect(existsSync(expectedLogsTarget)).toBe(true);
    expect(lstatSync(expectedProjectsTarget).isDirectory()).toBe(true);
    expect(lstatSync(expectedLogsTarget).isDirectory()).toBe(true);
  });

  it('fails loud when HARMONY_TRANSCRIPT_MOUNT_ROOT is set but CONDUCTION_ID is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b788-missing-conduction-'));
    const result = runTranscriptBlock({
      HARMONY_TRANSCRIPT_MOUNT_ROOT: join(dir, 'gcs-mount'),
      TICKET: 'B-788',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/CONDUCTION_ID is not/);
  });

  it('fails loud when HARMONY_TRANSCRIPT_MOUNT_ROOT is set but TICKET is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b788-missing-ticket-'));
    const result = runTranscriptBlock({
      HARMONY_TRANSCRIPT_MOUNT_ROOT: join(dir, 'gcs-mount'),
      CONDUCTION_ID: 'cond-b788-2',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/TICKET is not/);
  });

  it('is a complete no-op when HARMONY_TRANSCRIPT_MOUNT_ROOT is unset — pins the local-docker/human-machine unchanged guarantee', () => {
    const result = runTranscriptBlock({ CONDUCTION_ID: 'cond-b788-3', TICKET: 'B-788' });
    expect(result.status).toBe(0);

    const projectsPath = join(result.home, '.claude', 'projects');
    const logsPath = join(result.home, '.claude', 'logs');
    // Still the ORIGINAL real, pre-created directories — never removed, never replaced by a symlink.
    expect(lstatSync(projectsPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(logsPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(projectsPath).isDirectory()).toBe(true);
    expect(lstatSync(logsPath).isDirectory()).toBe(true);
  });
});

describe.skipIf(!SUBPROCESS_CAPABLE)('entrypoint.sh: B-718 cross-conduction resume discovery (cloud profile)', () => {
  const entrypointScript = readFileSync(entrypointPath, 'utf8');

  /** Same block extraction as the B-788 describe block above, EXTENDED (B-772 round 2) to also
   *  capture the `b772_finish_cross_conduction_resume` function definition immediately following
   *  the `if [ -n "${HARMONY_TRANSCRIPT_MOUNT_ROOT:-}" ]; then ... fi` block — the ACTUAL --resume
   *  injection now lives in that function (called separately, once $PLUGIN_DIR is resolved; see
   *  entrypoint.sh's own comment on why), not inside the `if` itself, so the harness must call it
   *  too for these tests to observe the injection at all. */
  function extractTranscriptBlock(): string {
    const at = entrypointScript.indexOf('if [ -n "${HARMONY_TRANSCRIPT_MOUNT_ROOT:-}" ]; then');
    expect(at).toBeGreaterThanOrEqual(0);
    const fnAt = entrypointScript.indexOf('b772_finish_cross_conduction_resume() {', at);
    expect(fnAt).toBeGreaterThan(at);
    const fnEnd = entrypointScript.indexOf('\n}', fnAt);
    expect(fnEnd).toBeGreaterThan(fnAt);
    return entrypointScript.slice(at, fnEnd + '\n}'.length);
  }

  function runTranscriptBlock(
    env: NodeJS.ProcessEnv,
    mountRoot: string,
  ): { status: number | null; stderr: string; home: string } {
    const dir = mkdtempSync(join(tmpdir(), 'b718-entrypoint-resume-'));
    const homeDir = join(dir, 'home');
    mkdirSync(homeDir);
    mkdirSync(join(homeDir, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(homeDir, '.claude', 'logs'), { recursive: true });

    const block = extractTranscriptBlock();
    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        block,
        // Fake — none of these tests set HARMONY_MODEL, so b772_finish_cross_conduction_resume
        // never actually reaches the node accessor call; it just performs the plain injection.
        'b772_finish_cross_conduction_resume "/fake/plugin"',
        'echo "CLAUDE_HEADLESS_FLAGS=[${CLAUDE_HEADLESS_FLAGS:-}]"',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );

    try {
      const stdout = execFileSync('bash', [scriptFile], {
        env: { ...env, HOME: homeDir, PATH: process.env.PATH, HARMONY_TRANSCRIPT_MOUNT_ROOT: mountRoot },
      });
      return { status: 0, stderr: stdout.toString(), home: homeDir };
    } catch (err) {
      const e = err as { status: number | null; stderr?: Buffer | string };
      return { status: e.status, stderr: (e.stderr ?? '').toString(), home: homeDir };
    }
  }

  it('injects --resume with the newest SIBLING conduction session id when session_resume is enabled and this conduction has no session yet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b718-mount-root-'));
    const oldSlug = join(dir, 'B-718', 'cond-old', 'projects', '-workspace-workspace');
    mkdirSync(oldSlug, { recursive: true });
    writeFileSync(join(oldSlug, 'sess-old.jsonl'), '{}\n');

    const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
      'base64',
    );
    const result = runTranscriptBlock(
      { CONDUCTION_ID: 'cond-new', TICKET: 'B-718', HARMONY_RUN_CONFIG_JSON: runConfig },
      dir,
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[ --resume sess-old]');
  });

  it('does NOT inject --resume when session_resume is disabled (default)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b718-mount-root-'));
    const oldSlug = join(dir, 'B-718', 'cond-old', 'projects', '-workspace-workspace');
    mkdirSync(oldSlug, { recursive: true });
    writeFileSync(join(oldSlug, 'sess-old.jsonl'), '{}\n');

    const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: false } })).toString(
      'base64',
    );
    const result = runTranscriptBlock(
      { CONDUCTION_ID: 'cond-new', TICKET: 'B-718', HARMONY_RUN_CONFIG_JSON: runConfig },
      dir,
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
  });

  it('does NOT inject --resume when no HARMONY_RUN_CONFIG_JSON/PATH is set at all (byte-for-byte unchanged default)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b718-mount-root-'));
    mkdirSync(join(dir, 'B-718', 'cond-old', 'projects', '-workspace-workspace'), { recursive: true });
    writeFileSync(
      join(dir, 'B-718', 'cond-old', 'projects', '-workspace-workspace', 'sess-old.jsonl'),
      '{}\n',
    );
    const result = runTranscriptBlock({ CONDUCTION_ID: 'cond-new', TICKET: 'B-718' }, dir);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
  });

  it('skips cross-conduction injection when the CURRENT conduction already has a session (same-conduction leg 2+ — left to provision.sh)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b718-mount-root-'));
    mkdirSync(join(dir, 'B-718', 'cond-old', 'projects', '-workspace-workspace'), { recursive: true });
    writeFileSync(
      join(dir, 'B-718', 'cond-old', 'projects', '-workspace-workspace', 'sess-old.jsonl'),
      '{}\n',
    );
    mkdirSync(join(dir, 'B-718', 'cond-new', 'projects', '-workspace-workspace'), { recursive: true });
    writeFileSync(
      join(dir, 'B-718', 'cond-new', 'projects', '-workspace-workspace', 'sess-mine.jsonl'),
      '{}\n',
    );

    const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
      'base64',
    );
    const result = runTranscriptBlock(
      { CONDUCTION_ID: 'cond-new', TICKET: 'B-718', HARMONY_RUN_CONFIG_JSON: runConfig },
      dir,
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
  });

  // B-772 round 2: the narrowed session-resume guard (cross-conduction half — entrypoint.sh). Uses
  // the REAL plugin dist so `harmony model context-budget` returns a real numeric budget.
  describe('B-772 round 2: cross-conduction session-resume guard (context-budget, EXECUTED)', () => {
    const REAL_PLUGIN_DIR = fileURLToPath(new URL('../../', import.meta.url));

    function runTranscriptBlockWithRealPluginDir(
      env: NodeJS.ProcessEnv,
      mountRoot: string,
    ): { status: number | null; stderr: string } {
      const dir = mkdtempSync(join(tmpdir(), 'b772-entrypoint-budget-'));
      const homeDir = join(dir, 'home');
      mkdirSync(homeDir);
      mkdirSync(join(homeDir, '.claude', 'projects'), { recursive: true });
      mkdirSync(join(homeDir, '.claude', 'logs'), { recursive: true });

      const block = extractTranscriptBlock();
      const scriptFile = join(dir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'exec 2>&1', // merge stderr into stdout so the guard's logged reasoning is observable
          block,
          `b772_finish_cross_conduction_resume "${REAL_PLUGIN_DIR}"`,
          'echo "CLAUDE_HEADLESS_FLAGS=[${CLAUDE_HEADLESS_FLAGS:-}]"',
          '',
        ].join('\n'),
        { mode: 0o700 },
      );

      try {
        const stdout = execFileSync('bash', [scriptFile], {
          env: { ...env, HOME: homeDir, PATH: process.env.PATH, HARMONY_TRANSCRIPT_MOUNT_ROOT: mountRoot },
        });
        return { status: 0, stderr: stdout.toString() };
      } catch (err) {
        const e = err as { status: number | null; stderr?: Buffer | string };
        return { status: e.status, stderr: (e.stderr ?? '').toString() };
      }
    }

    it('does NOT inject --resume when the sibling session exceeds the model\'s context budget, and logs why', () => {
      const dir = mkdtempSync(join(tmpdir(), 'b772-mount-root-'));
      const oldSlug = join(dir, 'B-772', 'cond-old', 'projects', '-workspace-workspace');
      mkdirSync(oldSlug, { recursive: true });
      const sessionFile = join(oldSlug, 'sess-old.jsonl');
      writeFileSync(sessionFile, '');
      truncateSync(sessionFile, 60 * 1024 * 1024 + 1); // over claude-haiku-5-5's 60MB budget

      const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
        'base64',
      );
      const result = runTranscriptBlockWithRealPluginDir(
        {
          CONDUCTION_ID: 'cond-new',
          TICKET: 'B-772',
          HARMONY_RUN_CONFIG_JSON: runConfig,
          HARMONY_MODEL: 'claude-haiku-5-5',
        },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
      expect(result.stderr).toContain('sibling session sess-old is');
      expect(result.stderr).toContain('NOT injecting --resume (session-resume guard)');
    });

    it('still injects --resume when the sibling session is well under the budget', () => {
      const dir = mkdtempSync(join(tmpdir(), 'b772-mount-root-small-'));
      const oldSlug = join(dir, 'B-772', 'cond-old', 'projects', '-workspace-workspace');
      mkdirSync(oldSlug, { recursive: true });
      writeFileSync(join(oldSlug, 'sess-old.jsonl'), '{}\n');

      const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
        'base64',
      );
      const result = runTranscriptBlockWithRealPluginDir(
        {
          CONDUCTION_ID: 'cond-new',
          TICKET: 'B-772',
          HARMONY_RUN_CONFIG_JSON: runConfig,
          HARMONY_MODEL: 'claude-haiku-5-5',
        },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[ --resume sess-old]');
    });

    it('does not apply the guard at all when HARMONY_MODEL is unset', () => {
      const dir = mkdtempSync(join(tmpdir(), 'b772-mount-root-nomodel-'));
      const oldSlug = join(dir, 'B-772', 'cond-old', 'projects', '-workspace-workspace');
      mkdirSync(oldSlug, { recursive: true });
      const sessionFile = join(oldSlug, 'sess-old.jsonl');
      writeFileSync(sessionFile, '');
      truncateSync(sessionFile, 60 * 1024 * 1024 + 1); // huge, but no model to compare against

      const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
        'base64',
      );
      const result = runTranscriptBlockWithRealPluginDir(
        { CONDUCTION_ID: 'cond-new', TICKET: 'B-772', HARMONY_RUN_CONFIG_JSON: runConfig },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[ --resume sess-old]');
    });

    // B-1527: the token ceiling on the cross-conduction path (after the byte guard).
    function siblingWithTokens(contextTokens: number | null): string {
      const dir = mkdtempSync(join(tmpdir(), 'b1527-mount-root-'));
      const oldSlug = join(dir, 'B-772', 'cond-old', 'projects', '-workspace-workspace');
      mkdirSync(oldSlug, { recursive: true });
      const line =
        contextTokens === null
          ? '{"type":"queue-operation"}'
          : JSON.stringify({
              type: 'assistant',
              isSidechain: false,
              message: {
                model: 'claude-opus-5-5',
                usage: { input_tokens: 0, cache_read_input_tokens: contextTokens, cache_creation_input_tokens: 0, output_tokens: 1 },
              },
            });
      writeFileSync(join(oldSlug, 'sess-old.jsonl'), `${line}\n`);
      return dir;
    }
    const rc = (v: Record<string, unknown>) => Buffer.from(JSON.stringify(v)).toString('base64');

    it('B-1527: does NOT inject --resume above the token ceiling, and exports the skip for provision.sh', () => {
      const dir = siblingWithTokens(480_000);
      const result = runTranscriptBlockWithRealPluginDir(
        { CONDUCTION_ID: 'cond-new', TICKET: 'B-772', HARMONY_RUN_CONFIG_JSON: rc({ session_resume: { enabled: true } }) },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
      expect(result.stderr).toContain('B-1527 resume-guard (cross-conduction): prior session 480000 tokens, ceiling 400000 (default)');
      expect(result.stderr).toContain('NOT injecting --resume, starting fresh');
      // the skipped session is not copied into this conduction's tree
      expect(existsSync(join(dir, 'B-772', 'cond-new', 'projects', '-workspace-workspace', 'sess-old.jsonl'))).toBe(false);
    });

    it('B-1527: injects --resume below the token ceiling', () => {
      const dir = siblingWithTokens(120_000);
      const result = runTranscriptBlockWithRealPluginDir(
        { CONDUCTION_ID: 'cond-new', TICKET: 'B-772', HARMONY_RUN_CONFIG_JSON: rc({ session_resume: { enabled: true } }) },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[ --resume sess-old]');
    });

    it('B-1527: injects --resume when the sibling session cannot be measured', () => {
      const dir = siblingWithTokens(null);
      const result = runTranscriptBlockWithRealPluginDir(
        { CONDUCTION_ID: 'cond-new', TICKET: 'B-772', HARMONY_RUN_CONFIG_JSON: rc({ session_resume: { enabled: true } }) },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('unmeasured (no-qualifying-record)');
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[ --resume sess-old]');
    });

    it('B-1527: honours a run override of the ceiling', () => {
      const dir = siblingWithTokens(120_000);
      const result = runTranscriptBlockWithRealPluginDir(
        {
          CONDUCTION_ID: 'cond-new',
          TICKET: 'B-772',
          HARMONY_RUN_CONFIG_JSON: rc({ session_resume: { enabled: true, max_context_tokens: 100_000 } }),
        },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('ceiling 100000 (run-override)');
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
    });

    // B-1527: run the entrypoint's cross-conduction finish, then exec provision.sh's resume block
    // (extracted verbatim), as the real entrypoint does, against ONE sibling session, with a
    // recorder CLI: resume-guard and agent go to the real dist, skip-note is only recorded.
    function runEntrypointThenProvision(contextTokens: number): { output: string; calls: string[] } {
      const mountRoot = siblingWithTokens(contextTokens);
      const dir = mkdtempSync(join(tmpdir(), 'b1527-once-'));
      const homeDir = join(dir, 'home');
      mkdirSync(join(homeDir, '.claude', 'projects'), { recursive: true });
      mkdirSync(join(homeDir, '.claude', 'logs'), { recursive: true });
      const recorder = join(dir, 'calls.log');
      const pluginDir = join(dir, 'plugin');
      mkdirSync(join(pluginDir, 'dist', 'bin'), { recursive: true });
      const realCli = join(REAL_PLUGIN_DIR, 'dist', 'bin', 'harmony.js');
      writeFileSync(
        join(pluginDir, 'dist', 'bin', 'harmony.js'),
        [
          'const argv = process.argv.slice(2);',
          `require('node:fs').appendFileSync(${JSON.stringify(recorder)}, argv.join(' ') + '\\n');`,
          "if (argv[0] === 'session' && argv[1] === 'skip-note') process.exit(0);",
          "if (argv[0] !== 'agent' && !(argv[0] === 'session' && argv[1] === 'resume-guard')) process.exit(1);",
          `const r = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(realCli)}, ...argv], { stdio: 'inherit' });`,
          'process.exit(r.status ?? 1);',
          '',
        ].join('\n'),
      );
      const claudeStub = mkdtempSync(join(tmpdir(), 'b1527-once-claude-'));
      writeFileSync(
        join(claudeStub, 'claude'),
        ['#!/usr/bin/env bash', 'if printf \'%s\\n\' "$@" | grep -q -- --resume; then echo RESUMED; else echo COLD_STARTED; fi', 'exit 0', ''].join('\n'),
        { mode: 0o755 },
      );
      const provisionText = readFileSync(provisionPath, 'utf8');
      const start = provisionText.indexOf('# --- B-718: same-conduction resume discovery + best-effort --resume wiring (AC5). -----------');
      const endMarker = 'exit "$LEG_EXIT"';
      const end = provisionText.indexOf(endMarker, start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const provisionScript = join(dir, 'provision-part.sh');
      writeFileSync(
        provisionScript,
        ['#!/usr/bin/env bash', 'set -euo pipefail', `PLUGIN_DIR="${pluginDir}"`, 'PROMPT="/harmony-plugin:harmony-conduct B-772 --one-shot"', provisionText.slice(start, end + endMarker.length), ''].join('\n'),
        { mode: 0o700 },
      );
      const entryScript = join(dir, 'entry-part.sh');
      writeFileSync(
        entryScript,
        ['#!/usr/bin/env bash', 'set -euo pipefail', 'exec 2>&1', extractTranscriptBlock(), `b772_finish_cross_conduction_resume "${pluginDir}"`, `exec bash "${provisionScript}"`, ''].join('\n'),
        { mode: 0o700 },
      );
      const output = execFileSync('bash', [entryScript], {
        env: {
          CONDUCTION_ID: 'cond-new',
          TICKET: 'B-772',
          HARMONY_RUN_CONFIG_JSON: rc({ session_resume: { enabled: true } }),
          HARMONY_TRANSCRIPT_MOUNT_ROOT: mountRoot,
          HOME: homeDir,
          PATH: `${claudeStub}:${process.env.PATH}`,
        },
      }).toString();
      const calls = existsSync(recorder) ? readFileSync(recorder, 'utf8').split('\n').filter(Boolean) : [];
      return { output, calls };
    }

    it('B-1527: a cross-conduction skip is decided once and commented once', () => {
      const { output, calls } = runEntrypointThenProvision(480_000);
      expect(output).toContain('COLD_STARTED');
      expect(output).not.toContain('RESUMED');
      expect(calls.filter((c) => c.startsWith('session resume-guard'))).toHaveLength(1);
      const notes = calls.filter((c) => c.startsWith('session skip-note'));
      expect(notes).toEqual([
        'session skip-note --ticket B-772 --tokens 480000 --ceiling 400000 --source default --path cross-conduction',
      ]);
    });

    it('B-1527: a cross-conduction session below the ceiling resumes with no skip note', () => {
      const { output, calls } = runEntrypointThenProvision(120_000);
      expect(output).toContain('RESUMED');
      // entrypoint and provision both measure the same copied file and both say resume
      expect(calls.filter((c) => c.startsWith('session resume-guard'))).toHaveLength(2);
      expect(calls.filter((c) => c.startsWith('session skip-note'))).toHaveLength(0);
    });
  });

  it('never fails the script on a malformed HARMONY_RUN_CONFIG_JSON — best-effort degrade to no injection', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b718-mount-root-'));
    const result = runTranscriptBlock(
      { CONDUCTION_ID: 'cond-new', TICKET: 'B-718', HARMONY_RUN_CONFIG_JSON: 'not-valid-base64-json!!' },
      dir,
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
  });

  // B-895: the sibling session file must land INSIDE this conduction's own projects/<slug>
  // subtree (the directory $HOME/.claude/projects is symlinked onto, above) BEFORE --resume is
  // ever injected -- otherwise the CLI can never resolve the id locally, and injecting it is
  // confirmed (twice, in production) to always fail to attach.
  describe('B-895: sibling session file placement before --resume injection', () => {
    /** Same harness as runTranscriptBlock above, but merges stderr into stdout (`exec 2>&1`) so a
     *  logged failure reason is observable even on an otherwise-successful (exit 0) run —
     *  runTranscriptBlock only captures stderr on the execFileSync error path, which a clean
     *  best-effort decline (this describe's whole point) never takes. */
    function runTranscriptBlockMerged(
      env: NodeJS.ProcessEnv,
      mountRoot: string,
    ): { status: number | null; stderr: string; home: string } {
      const dir = mkdtempSync(join(tmpdir(), 'b895-entrypoint-resume-merged-'));
      const homeDir = join(dir, 'home');
      mkdirSync(homeDir);
      mkdirSync(join(homeDir, '.claude', 'projects'), { recursive: true });
      mkdirSync(join(homeDir, '.claude', 'logs'), { recursive: true });

      const block = extractTranscriptBlock();
      const scriptFile = join(dir, 'harness.sh');
      writeFileSync(
        scriptFile,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'exec 2>&1',
          block,
          'b772_finish_cross_conduction_resume "/fake/plugin"',
          'echo "CLAUDE_HEADLESS_FLAGS=[${CLAUDE_HEADLESS_FLAGS:-}]"',
          '',
        ].join('\n'),
        { mode: 0o700 },
      );

      try {
        const stdout = execFileSync('bash', [scriptFile], {
          env: { ...env, HOME: homeDir, PATH: process.env.PATH, HARMONY_TRANSCRIPT_MOUNT_ROOT: mountRoot },
        });
        return { status: 0, stderr: stdout.toString(), home: homeDir };
      } catch (err) {
        const e = err as { status: number | null; stderr?: Buffer | string };
        return { status: e.status, stderr: (e.stderr ?? '').toString(), home: homeDir };
      }
    }

    it('copies the sibling session file into THIS conduction\'s own projects/<slug> subtree (content matches) before injecting --resume', () => {
      const dir = mkdtempSync(join(tmpdir(), 'b895-mount-root-'));
      const oldSlug = join(dir, 'B-895', 'cond-old', 'projects', '-workspace-workspace');
      mkdirSync(oldSlug, { recursive: true });
      writeFileSync(join(oldSlug, 'sess-old.jsonl'), '{"hello":"sibling session content"}\n');

      const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
        'base64',
      );
      const result = runTranscriptBlock(
        { CONDUCTION_ID: 'cond-new', TICKET: 'B-895', HARMONY_RUN_CONFIG_JSON: runConfig },
        dir,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[ --resume sess-old]');

      const copiedPath = join(dir, 'B-895', 'cond-new', 'projects', '-workspace-workspace', 'sess-old.jsonl');
      expect(existsSync(copiedPath)).toBe(true);
      expect(readFileSync(copiedPath, 'utf8')).toBe('{"hello":"sibling session content"}\n');
    });

    it('does NOT inject --resume when the sibling session file placement fails, and logs why', () => {
      const dir = mkdtempSync(join(tmpdir(), 'b895-mount-root-fail-'));
      const oldSlug = join(dir, 'B-895', 'cond-old', 'projects', '-workspace-workspace');
      mkdirSync(oldSlug, { recursive: true });
      writeFileSync(join(oldSlug, 'sess-old.jsonl'), '{}\n');

      // Pre-create the CURRENT conduction's own `projects` dir and make it unwritable, so the
      // copy's `mkdir -p <projects>/<slug>` fails -- simulating a permission error at the
      // destination.
      const newProjectsDir = join(dir, 'B-895', 'cond-new', 'projects');
      mkdirSync(newProjectsDir, { recursive: true });
      chmodSync(newProjectsDir, 0o500);
      try {
        const runConfig = Buffer.from(JSON.stringify({ session_resume: { enabled: true } })).toString(
          'base64',
        );
        const result = runTranscriptBlockMerged(
          { CONDUCTION_ID: 'cond-new', TICKET: 'B-895', HARMONY_RUN_CONFIG_JSON: runConfig },
          dir,
        );
        expect(result.status).toBe(0);
        expect(result.stderr).toContain('CLAUDE_HEADLESS_FLAGS=[]');
        expect(result.stderr).toContain('failed to copy sibling session sess-old');
        expect(result.stderr).toContain('declining to inject --resume and cold-starting instead');
      } finally {
        chmodSync(newProjectsDir, 0o700);
      }
    });
  });
});

// B-929 lever 2 (cloud path): cloud-worker-launch.sh resolves the deployment's worker image and
// hands it to the EXISTING `gcloud run jobs update` call as --image. The resolution block is
// EXTRACTED VERBATIM from the real script and EXECUTED here (same discipline as the B-718 resume
// block above — a prose-pinned assertion about a shell script is not trusted in this file), with a
// stub `node` standing in for `harmony config get`.
describe.skipIf(!SUBPROCESS_CAPABLE)('cloud-worker-launch.sh: B-929 worker-image resolution', () => {
  const launchScript = readFileSync(
    fileURLToPath(new URL('../../container/cloud-worker-launch.sh', import.meta.url)),
    'utf8',
  );

  function extractResolutionBlock(): string {
    const start = launchScript.indexOf('# B-929 lever 2: which worker IMAGE');
    expect(start).toBeGreaterThanOrEqual(0);
    const endMarker = '# --- end B-929 worker-image resolution';
    const end = launchScript.indexOf(endMarker, start);
    expect(end).toBeGreaterThan(start);
    return launchScript.slice(start, end);
  }

  /** Runs the block with a fake `harmony config get` that prints `configured` (or nothing, when
   *  null — the "no deployment config" case). Returns the resolved WORKER_IMAGE_REF. */
  function resolve(configured: string | null, env: NodeJS.ProcessEnv = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'b929-image-resolve-'));
    const pluginDir = join(dir, 'plugin');
    mkdirSync(join(pluginDir, 'dist', 'bin'), { recursive: true });
    writeFileSync(join(pluginDir, 'dist', 'bin', 'harmony.js'), '// stub target\n');

    const stubBin = join(dir, 'bin');
    mkdirSync(stubBin, { recursive: true });
    // The block calls `node <harmony.js> config get worker_image`; this stub answers it.
    writeFileSync(
      join(stubBin, 'node'),
      configured === null
        ? ['#!/usr/bin/env bash', 'exit 1', ''].join('\n')
        : ['#!/usr/bin/env bash', `printf '%s' '${configured}'`, ''].join('\n'),
      { mode: 0o755 },
    );

    const scriptFile = join(dir, 'harness.sh');
    writeFileSync(
      scriptFile,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        ': "${CLOUDSDK_CORE_PROJECT:=harmony-conductor}"',
        extractResolutionBlock(),
        'printf "%s" "$WORKER_IMAGE_REF"',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    return execFileSync('bash', [scriptFile], {
      env: { ...env, HARMONY_PLUGIN_DIR: pluginDir, PATH: `${stubBin}:${process.env.PATH}` },
    }).toString();
  }

  it('resolves a BARE name against the deployment registry', () => {
    expect(resolve('harmony-build-env')).toBe(
      'us-central1-docker.pkg.dev/harmony-conductor/harmony-workers/harmony-build-env',
    );
  });

  it('uses a FULLY-QUALIFIED ref verbatim (another registry, or a pinned tag)', () => {
    const full = 'europe-west1-docker.pkg.dev/acme/images/acme-build-env:0.14.171';
    expect(resolve(full)).toBe(full);
  });

  it('honours HARMONY_WORKER_IMAGE_REGISTRY for a bare name (config not constants)', () => {
    expect(resolve('acme-build-env', { HARMONY_WORKER_IMAGE_REGISTRY: 'reg.example/acme' })).toBe(
      'reg.example/acme/acme-build-env',
    );
  });

  it('resolves NOTHING when no deployment config answers — so no --image flag is passed and the job is left exactly as it was', () => {
    expect(resolve(null)).toBe('');
  });

  it('the update call passes --image ONLY through that resolved value, and only when it is non-empty', () => {
    // The flag is built as an ARRAY that stays empty when nothing resolved, so the pre-B-929
    // command line is reproduced byte-for-byte on a machine with no deployment config.
    expect(launchScript).toContain('B929_IMAGE_FLAG=()');
    expect(launchScript).toContain('B929_IMAGE_FLAG=(--image="$WORKER_IMAGE_REF")');
    expect(launchScript).toContain('"${B929_IMAGE_FLAG[@]}" \\');
    // And it rides the EXISTING update call — no second gcloud invocation was added. Counted on
    // COMMAND lines only (a line starting with the command), so the two prose references to it in
    // this script's comments do not inflate the count.
    const updateInvocations = launchScript
      .split('\n')
      .filter((line) => line.startsWith('gcloud run jobs update'));
    expect(updateInvocations).toHaveLength(1);
  });
});

// B-929 lever 1 (wiring): provision.sh must actually CALL the activation, once per cloned repo,
// non-fatally — the script itself is unit-tested in src/container/activate-toolchain.test.ts, but
// nothing there proves it is ever invoked.
describe('provision.sh: B-929 toolchain activation wiring', () => {
  const provisionScript = readFileSync(provisionPath, 'utf8');

  it('invokes container/activate-toolchain.sh from the CLONED plugin dir', () => {
    expect(provisionScript).toContain('"$PLUGIN_DIR/container/activate-toolchain.sh" "$B929_REPO_PATH"');
  });

  it('iterates the SAME repo set entrypoint.sh cloned — HARMONY_REPOS_JSON, else the three-slot fallback', () => {
    expect(provisionScript).toContain('HARMONY_REPOS_JSON');
    expect(provisionScript).toContain("jq -r '.[].path'");
    for (const path of ['/workspace/workspace', '/workspace/workspace/web', '/workspace/workspace/plugin']) {
      expect(provisionScript).toContain(path);
    }
  });

  it('is NON-FATAL: a failed activation warns and the leg continues on the image default', () => {
    expect(provisionScript).toContain('WARNING — toolchain activation failed');
  });

  it('runs BEFORE the mode hand-off, so the agent it execs inherits the activated toolchain', () => {
    const activationAt = provisionScript.indexOf('B-929: per-repo toolchain activation');
    const handOffAt = provisionScript.indexOf('# --- Hand off.');
    expect(activationAt).toBeGreaterThan(0);
    expect(handOffAt).toBeGreaterThan(activationAt);
  });
});

// --- B-1030: bash-3.2-safe expansion of possibly-empty arrays in provision.sh -------------------
// macOS's stock bash 3.2 treats a bare `"${arr[@]}"` / `"${arr[*]}"` of an EMPTY array under
// `set -u` as "unbound variable"; bash >= 4.4 expands it to nothing. provision.sh must use the
// `${arr[@]+"${arr[@]}"}` form for every array it can leave empty, so the Mac test run works and
// workers (bash 5) still get byte-identical command lines.
describe('provision.sh: no bare expansion of a possibly-empty array (B-1030)', () => {
  const script = readFileSync(provisionPath, 'utf8');

  // Names that may be legitimately expanded bare, each with its reason.
  const BARE_ALLOWED = new Set<string>([
    // Length-checked by the surrounding `if [ "${#RENDER_REPO_ARGS[@]}" -gt 0 ]`.
    'RENDER_REPO_ARGS',
    // Reset to () but filled from `harmony agent argv` before every use.
    'AGENT_ARGV',
  ]);

  function possiblyEmptyArrays(): Set<string> {
    const names = new Set<string>();
    // Every `name=()` — plain or inside a `local a=() b=() ...` line (several per line).
    for (const m of script.matchAll(/(?:^|[\s;])([A-Za-z_][A-Za-z0-9_]*)=\(\)/gm)) names.add(m[1]);
    // Assigned from a possibly-empty word list: `EXTRA_HEADLESS_FLAGS_BASE=(${CLAUDE_HEADLESS_FLAGS:-})`.
    names.add('EXTRA_HEADLESS_FLAGS_BASE');
    return names;
  }

  it('finds the known possibly-empty arrays (the scan cannot silently find nothing)', () => {
    const names = possiblyEmptyArrays();
    for (const expected of [
      'window_args',
      'resume_args',
      'model_args',
      'duration_args',
      'usage_args',
      'error_args',
      'stderr_args',
      'B895_REMAINING',
      'B1148_CHECK_AGENT',
      'EXTRA_HEADLESS_FLAGS_BASE',
    ]) {
      expect(names, `candidate set is missing ${expected}`).toContain(expected);
    }
  });

  it('has no bare "${name[@]}" or "${name[*]}" for any of them', () => {
    const offenders: string[] = [];
    const lines = script.split('\n');
    for (const name of possiblyEmptyArrays()) {
      if (BARE_ALLOWED.has(name)) continue;
      const bare = new RegExp(`"\\$\\{${name}\\[[@*]\\]\\}"`);
      lines.forEach((line, i) => {
        // Strip the safe form first: its inner `"${name[@]}"` is guarded by the `+` test.
        const stripped = line
          .split(`\${${name}[@]+"\${${name}[@]}"}`).join('')
          .split(`\${${name}[*]+"\${${name}[*]}"}`).join('');
        if (bare.test(stripped)) offenders.push(`${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe.skipIf(BASH_VERSION === undefined)('B-1030: safe array expansion is byte-identical to the bare form', () => {
  it('prints the same argument list for every array shape, bare vs safe, [@] and [*]', () => {
    const version = execFileSync('bash', ['-c', 'echo $BASH_VERSION'], { encoding: 'utf8' }).trim();
    console.log('B-1030 equivalence test ran under bash', version);

    const bashScript = `set -euo pipefail
show() { printf '%s args\\n' "$#"; for a in "$@"; do printf '[%s]\\n' "$a"; done; }
old_bash=0
if [ "\${BASH_VERSINFO[0]}" -lt 4 ] || { [ "\${BASH_VERSINFO[0]}" -eq 4 ] && [ "\${BASH_VERSINFO[1]}" -lt 4 ]; }; then old_bash=1; fi
check() {
  local shape="$1"; shift
  local arr=("$@")
  if [ "$#" -eq 0 ]; then arr=(); fi
  echo "== $shape @ bare"
  if [ "$#" -eq 0 ] && [ "$old_bash" -eq 1 ]; then echo "0 args"; else show "\${arr[@]}"; fi
  echo "== $shape @ safe"
  show \${arr[@]+"\${arr[@]}"}
  echo "== $shape * bare"
  if [ "$#" -eq 0 ] && [ "$old_bash" -eq 1 ]; then echo "1 args"; echo "[]"; else show "\${arr[*]}"; fi
  echo "== $shape * safe"
  show "\${arr[*]+"\${arr[*]}"}"
}
check empty
check one alpha
check two alpha beta
check spaces "a b" "  leading" "trailing  "
check empty-string ""
check glob '*' '?' '[ab]'
`;
    const dir = mkdtempSync(join(tmpdir(), 'b1030-'));
    const file = join(dir, 'equiv.sh');
    writeFileSync(file, bashScript);
    const out = execFileSync('bash', [file], { encoding: 'utf8', cwd: dir });

    const blocks = new Map<string, string>();
    let key = '';
    for (const line of out.replace(/\n$/, '').split('\n')) {
      if (line.startsWith('== ')) {
        key = line.slice(3);
        blocks.set(key, '');
      } else if (key) {
        blocks.set(key, blocks.get(key) + line + '\n');
      }
    }
    const shapes = ['empty', 'one', 'two', 'spaces', 'empty-string', 'glob'];
    for (const shape of shapes) {
      for (const form of ['@', '*']) {
        const bare = blocks.get(`${shape} ${form} bare`);
        const safe = blocks.get(`${shape} ${form} safe`);
        expect(bare, `${shape} ${form} bare missing`).toBeDefined();
        expect(safe, `${shape} ${form} [${form}]`).toBe(bare);
      }
    }
    expect(blocks.get('empty @ safe')).toBe('0 args\n');
    expect(blocks.get('empty * safe')).toBe('1 args\n[]\n');
    expect(blocks.get('spaces @ safe')).toBe('3 args\n[a b]\n[  leading]\n[trailing  ]\n');
    expect(blocks.get('spaces * safe')).toBe('1 args\n[a b   leading trailing  ]\n');
    expect(blocks.get('empty-string @ safe')).toBe('1 args\n[]\n');
    expect(blocks.get('glob @ safe')).toBe('3 args\n[*]\n[?]\n[[ab]]\n');
  });
});
