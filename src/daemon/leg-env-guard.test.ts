// B-1523: the leg environment is refused before launch when its consumer would deliver it only in part.
//
// kubectl reads `--from-env-file` with a 64 KiB per-line bufio.Scanner and ignores the scanner's error, so an
// over-long line drops itself and every later line (GIT_TOKEN among them) while kubectl exits 0. The gke cases run
// container/gke/gke-worker-launch.sh against the stub kubectl (src/daemon/fixtures/stub-kubectl-gke.sh), which
// reads an env file the same way. The guard itself (container/leg-env-guard.sh) is unit-tested on the cloud YAML
// and docker-host env formats. A real-kubectl reproduction runs only where kubectl is installed and says so loudly
// when it is skipped.
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
const LAUNCH = join(REPO, 'container/gke/gke-worker-launch.sh');
const GUARD = join(REPO, 'container/leg-env-guard.sh');
const LAUNCH_CONTEXT = join(REPO, 'container/figma/launch-context.sh');
const STUB_KUBECTL = fileURLToPath(new URL('./fixtures/stub-kubectl-gke.sh', import.meta.url));

const CAPABLE = (() => {
  try {
    execFileSync('bash', ['-c', 'command -v bash'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const REAL_KUBECTL = (() => {
  const r = spawnSync('bash', ['-c', 'command -v kubectl'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
})();

const CID = 'cond1523-guard-gke';
const TICKET = 'B-1523';
const SECRET_VALUE = 'ghs_stub_secret_value_b1523';
const COMPLETE = { metadata: { name: 'j' }, status: { succeeded: 1, conditions: [{ type: 'Complete', status: 'True' }] } };
const CLEAN_POD = { items: [{ metadata: { name: 'leg-pod' }, status: { phase: 'Succeeded' } }] };
const OK_SEQ = { STUB_JOB_SEQ: JSON.stringify([COMPLETE]), STUB_PODS_SEQ: JSON.stringify([CLEAN_POD]) };
const WS = '11111111-1111-4111-8111-111111111111';

interface World { dir: string; logs: string; home: string; env: Record<string, string> }

function makeWorld(extra: Record<string, string> = {}): World {
  const dir = mkdtempSync(join(tmpdir(), 'b1523-guard-'));
  const bin = join(dir, 'bin');
  const logs = join(dir, 'logs');
  const home = join(dir, 'home');
  const plugin = join(dir, 'plugin');
  for (const d of [bin, logs, home, join(plugin, 'scripts'), join(plugin, 'dist/bin')]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(plugin, 'scripts/mint-installation-token.mjs'),
    `import { writeFileSync } from 'node:fs';
const a = process.argv; const out = a[a.indexOf('--out') + 1];
writeFileSync(out, 'GIT_TOKEN=${SECRET_VALUE}\\nHARMONY_RUN_CONFIG_JSON=' + a[a.indexOf('--run-config') + 1] + '\\n');
`,
  );
  // `harmony figma context` answers from a file (a 5,000-component context does not fit an env var comfortably).
  writeFileSync(
    join(plugin, 'dist/bin/harmony.js'),
    // No process.exit after the write: a large write to a pipe is flushed asynchronously.
    `if(process.argv[2] === "figma" && process.argv[3] === "context") { const f = process.env.STUB_FIGMA_CONTEXT_FILE; process.stdout.write(f ? require("fs").readFileSync(f, "utf8") : '{"state":"disconnected"}'); }\n`,
  );
  writeFileSync(join(bin, 'kubectl'), readFileSync(STUB_KUBECTL, 'utf8'), { mode: 0o755 });
  writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  // Figma token reads: the launcher host's gcloud writes the two pinned versions to the private directory.
  writeFileSync(
    join(bin, 'gcloud'),
    '#!/usr/bin/env bash\nfor arg; do case "$arg" in --out-file=*) printf fixture-token > "${arg#--out-file=}";; esac; done\n',
    { mode: 0o755 },
  );
  return {
    dir, logs, home,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, HARMONY_PLUGIN_DIR: plugin, STUB_LOGS: logs, HARMONY_GKE_POLL_S: '0', ...extra },
  };
}

const launch = (w: World, rc = '{}') => {
  const r = spawnSync('bash', [LAUNCH, CID, TICKET, rc, 'some-model'], { encoding: 'utf8', env: w.env });
  return { status: r.status, stderr: r.stderr };
};
const verbs = (w: World) => {
  const p = join(w.logs, 'kubectl.log');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('--END--\n').filter(Boolean).map((c) => c.replace(/\n$/, '').split('\n').join(' '));
};
const read = (w: World, f: string) => (existsSync(join(w.logs, f)) ? readFileSync(join(w.logs, f), 'utf8') : '');
const envKeys = (text: string) => text.split('\n').filter(Boolean).map((l) => l.slice(0, l.indexOf('=')));
const envValue = (text: string, key: string) => text.split('\n').find((l) => l.startsWith(key + '='))?.slice(key.length + 1);
const legEnvFile = (w: World) => join(w.home, '.harmony-conductions', TICKET, CID, 'leg-secret.env');
const bigRunConfig = (bytes: number) => JSON.stringify({ pad: 'x'.repeat(bytes) });

const components = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`Set ${i % 50}/Component ${i}`, i.toString(16).padStart(40, '0')]));
const BIG_CONTEXT = {
  state: 'connected',
  connections_enabled: true,
  workspace_id: WS,
  generation: 3,
  handle: 'designer',
  library_file_key: 'LIBKEY',
  working_file_key: 'WORKKEY',
  access_expires_at: '2999-01-01T00:00:00Z',
  access_version: `projects/harmony-conductor/secrets/harmony-figma-ws-${WS}-access/versions/4`,
  pat_version: `projects/harmony-conductor/secrets/harmony-figma-ws-${WS}-pat/versions/2`,
  library_map_version: 2,
  library_refreshed_at: '2026-11-30T10:00:00Z',
  library_map_error: null,
  library_components: components(5000),
  component_map: components(500),
};

describe.skipIf(!CAPABLE)('B-1523 gke: the leg secret is checked before anything is created', () => {
  it('an entry over 64 KiB is refused: key named, value never printed, non-zero exit, no PVC / Job / Secret', () => {
    const w = makeWorld(OK_SEQ);
    const r = launch(w, bigRunConfig(70_000));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Refusing to start: leg environment entry HARMONY_RUN_CONFIG_JSON is \d+ bytes, over the 60000-byte per-line cap — no leg launched/);
    expect(r.stderr).not.toContain(SECRET_VALUE);
    expect(r.stderr).not.toContain('x'.repeat(100));
    const v = verbs(w);
    expect(v.some((c) => c.includes('create -f -') || c.includes('apply -f -'))).toBe(false);
    expect(read(w, 'pvc.json')).toBe('');
    expect(existsSync(legEnvFile(w))).toBe(false);
  });

  it('a 40 KB entry delivers every key to the Secret', () => {
    const w = makeWorld(OK_SEQ);
    const r = launch(w, bigRunConfig(40_000));
    expect(r.status, r.stderr).toBe(0);
    const written = envKeys(read(w, 'envfile-copy'));
    const delivered = Object.keys(JSON.parse(read(w, 'secret.json')).data);
    expect(delivered.sort()).toEqual([...new Set(written)].sort());
    expect(delivered).toContain('GIT_TOKEN');
    expect(delivered).toContain('HARMONY_RUN_CONFIG_JSON');
  });

  it('a 5,000-component Figma context: the variable stays small and GIT_TOKEN reaches the Secret', () => {
    const w = makeWorld(OK_SEQ);
    const ctxFile = join(w.dir, 'figma-context.json');
    writeFileSync(ctxFile, JSON.stringify(BIG_CONTEXT));
    expect(readFileSync(ctxFile).length).toBeGreaterThan(300_000); // positive control: the row really is large
    w.env.STUB_FIGMA_CONTEXT_FILE = ctxFile;
    const r = launch(w);
    expect(r.status, r.stderr).toBe(0);
    const env = read(w, 'envfile-copy');
    const b64 = envValue(env, 'HARMONY_FIGMA_CONTEXT_B64') ?? '';
    expect(b64.length).toBeGreaterThan(0);
    expect(b64.length).toBeLessThan(2_000);
    const meta = JSON.parse(Buffer.from(b64, 'base64').toString());
    expect(meta).not.toHaveProperty('library_components');
    expect(meta).not.toHaveProperty('component_map');
    expect(meta).toMatchObject({ state: 'connected', generation: 3, library_file_key: 'LIBKEY', access_version: BIG_CONTEXT.access_version });
    // the leg secret, created after the Figma secret, holds GIT_TOKEN
    const secret = JSON.parse(read(w, 'secret.json'));
    expect(Object.keys(secret.data)).toContain('GIT_TOKEN');
    expect(verbs(w).some((c) => c.includes('--from-file=access-token='))).toBe(true);
  });

  it('a workspace with no Figma connection gets the same env keys and variable as before', () => {
    const w = makeWorld(OK_SEQ);
    const r = launch(w);
    expect(r.status, r.stderr).toBe(0);
    const env = read(w, 'envfile-copy');
    expect(envKeys(env)).toEqual([
      'CONDUCTION_ID', 'TICKET', 'HARMONY_FIGMA_CONTEXT_B64', 'GIT_TOKEN', 'HARMONY_TRANSCRIPT_MOUNT_ROOT', 'HARMONY_CONDUCTION_ID', 'HARMONY_RUN_CONFIG_JSON',
    ]);
    // the encoding the launcher used before B-1523: printf | base64 | tr -d '\n'
    const before = execFileSync('bash', ['-c', `printf '%s' '{"state":"disconnected","connections_enabled":false}' | base64 | tr -d '\\n'`], { encoding: 'utf8' });
    expect(envValue(env, 'HARMONY_FIGMA_CONTEXT_B64')).toBe(before);
  });

  it('a key lost between the pre-flight and the real create fails the create pipe and deletes the Job', () => {
    const w = makeWorld({ ...OK_SEQ, STUB_DRYRUN_DROP_KEY: 'GIT_TOKEN', STUB_DRYRUN_DROP_FROM: '2' });
    const r = launch(w);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('missing keys: GIT_TOKEN');
    expect(r.stderr).toContain('deleting job');
    expect(verbs(w).some((c) => c.includes('delete job'))).toBe(true);
    expect(read(w, 'secret.json')).toBe('');
    expect(existsSync(legEnvFile(w))).toBe(false);
  });
});

describe.skipIf(!CAPABLE)('B-1523 the stub kubectl reads an env file like kubectl 1.32', () => {
  it('stops silently at the first line over 65536 bytes, dropping it and every later line, and exits 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b1523-stub-'));
    const f = join(dir, 'e.env');
    writeFileSync(f, `A=1\nBIG=${'y'.repeat(70_000)}\nGIT_TOKEN=t\n`);
    const r = spawnSync('bash', [STUB_KUBECTL, '-n', 'ns', 'create', 'secret', 'generic', 's', `--from-env-file=${f}`, '--dry-run=client', '-o', 'json'], {
      encoding: 'utf8', env: { ...process.env, STUB_LOGS: dir },
    });
    expect(r.status).toBe(0);
    expect(Object.keys(JSON.parse(r.stdout).data)).toEqual(['A']);
    // a line that fits (65535 bytes + newline) is kept
    writeFileSync(f, `A=1\nBIG=${'y'.repeat(65_535 - 4)}\nGIT_TOKEN=t\n`);
    const ok = spawnSync('bash', [STUB_KUBECTL, 'create', 'secret', 'generic', 's', `--from-env-file=${f}`, '--dry-run=client', '-o', 'json'], {
      encoding: 'utf8', env: { ...process.env, STUB_LOGS: dir },
    });
    expect(Object.keys(JSON.parse(ok.stdout).data)).toEqual(['A', 'BIG', 'GIT_TOKEN']);
  });
});

// The guard, sourced exactly as the launchers source it.
const guard = (fn: string, args: string[], stdin?: string) => {
  const r = spawnSync('bash', ['-c', `. "$0"; ${fn} "$@"`, GUARD, ...args], { encoding: 'utf8', input: stdin });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout };
};
const tmpFile = (name: string, content: string) => {
  const p = join(mkdtempSync(join(tmpdir(), 'b1523-unit-')), name);
  writeFileSync(p, content);
  return p;
};

describe.skipIf(!CAPABLE)('B-1523 guard: key-set check on a kubectl dry-run', () => {
  const file = tmpFile('leg-secret.env', `CONDUCTION_ID=c\nTICKET=t\nHARMONY_FIGMA_CONTEXT_B64=abc\nGIT_TOKEN=${SECRET_VALUE}\nHARMONY_LEG=2\n`);
  it('a truncated dry-run (.data stops before GIT_TOKEN) is refused, naming every missing key', () => {
    const truncated = JSON.stringify({ kind: 'Secret', data: { CONDUCTION_ID: 'eA==', TICKET: 'eA==' } });
    const r = guard('leg_env_guard_keys', ['gke-worker-launch', file, 'envfile', 'secret-json'], truncated);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('gke-worker-launch: Refusing to start: the leg environment would arrive incomplete — missing keys: HARMONY_FIGMA_CONTEXT_B64, GIT_TOKEN, HARMONY_LEG');
    expect(r.stderr).not.toContain(SECRET_VALUE);
  });
  it('a complete dry-run passes; in tee mode the manifest passes through unchanged', () => {
    const full = JSON.stringify({ kind: 'Secret', data: { CONDUCTION_ID: 'eA==', TICKET: 'eA==', HARMONY_FIGMA_CONTEXT_B64: 'eA==', GIT_TOKEN: 'eA==', HARMONY_LEG: 'eA==' } });
    expect(guard('leg_env_guard_keys', ['gke-worker-launch', file, 'envfile', 'secret-json'], full).status).toBe(0);
    const tee = guard('leg_env_guard_keys', ['gke-worker-launch', file, 'envfile', 'secret-json-tee'], full);
    expect(tee.status).toBe(0);
    expect(tee.stdout).toBe(full);
    const bad = guard('leg_env_guard_keys', ['gke-worker-launch', file, 'envfile', 'secret-json-tee'], JSON.stringify({ data: {} }));
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).toBe('');
  });
  it('an unreadable dry-run answer is refused', () => {
    const r = guard('leg_env_guard_keys', ['gke-worker-launch', file, 'envfile', 'secret-json'], '');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('could not read the key set the consumer would deliver');
  });
});

describe.skipIf(!CAPABLE)('B-1523 guard: the cloud env-vars YAML', () => {
  const yaml = (extra = '') =>
    `CONDUCTION_ID: "c"\nTICKET: "t"\nGIT_TOKEN: "${SECRET_VALUE}"\nHARMONY_TRANSCRIPT_MOUNT_ROOT: "/mnt"\n${extra}HARMONY_FIGMA_CONTEXT_B64: "eyJzdGF0ZSI6ImRpc2Nvbm5lY3RlZCJ9"\n`;
  it('a file shaped like write_exec_env_file passes both checks', () => {
    const f = tmpFile('exec-env-vars.yaml', yaml('HARMONY_CODEX_TOKEN_ONLY: "1"\n'));
    expect(guard('leg_env_guard_cap', ['cloud-worker-launch', f, 'yaml', '32000']).status).toBe(0);
    expect(guard('leg_env_guard_keys', ['cloud-worker-launch', f, 'yaml']).status).toBe(0);
  });
  it('a value over 32000 bytes is refused by key and byte count, never by value', () => {
    const f = tmpFile('exec-env-vars.yaml', yaml(`HARMONY_RUN_CONFIG_JSON: "${'z'.repeat(32_001)}"\n`));
    const r = guard('leg_env_guard_cap', ['cloud-worker-launch', f, 'yaml', '32000']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toBe('cloud-worker-launch: Refusing to start: leg environment entry HARMONY_RUN_CONFIG_JSON is 32001 bytes, over the 32000-byte per-value cap — no leg launched\n');
    // 32000 exactly fits
    const at = tmpFile('exec-env-vars.yaml', yaml(`HARMONY_RUN_CONFIG_JSON: "${'z'.repeat(32_000)}"\n`));
    expect(guard('leg_env_guard_cap', ['cloud-worker-launch', at, 'yaml', '32000']).status).toBe(0);
  });
  it('a line the YAML consumer would misread (an embedded quote) is a missing key', () => {
    const f = tmpFile('exec-env-vars.yaml', yaml('HARMONY_MODEL: "bad"quote"\n'));
    const r = guard('leg_env_guard_keys', ['cloud-worker-launch', f, 'yaml']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('missing keys: HARMONY_MODEL');
    expect(r.stderr).not.toContain(SECRET_VALUE);
  });
});

describe.skipIf(!CAPABLE)('B-1523 guard: the docker-host run.env', () => {
  const env = (extra = '') => `HARMONY_API_TOKEN=base\nGIT_TOKEN=${SECRET_VALUE}\n${extra}HARMONY_FIGMA_CONTEXT_B64=eyJzdGF0ZSI6ImRpc2Nvbm5lY3RlZCJ9\n`;
  it('a run.env shaped like the mint output plus the Figma line passes both checks', () => {
    const f = tmpFile('run.env', env('# a comment\n\n'));
    expect(guard('leg_env_guard_cap', ['docker-host-worker-launch', f, 'envfile', '60000']).status).toBe(0);
    expect(guard('leg_env_guard_keys', ['docker-host-worker-launch', f, 'envfile']).status).toBe(0);
  });
  it('a line over 60000 bytes is refused by key and byte count', () => {
    const f = tmpFile('run.env', env(`OPENROUTER_API_KEY=${'k'.repeat(60_000)}\n`));
    const r = guard('leg_env_guard_cap', ['docker-host-worker-launch', f, 'envfile', '60000']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toBe('docker-host-worker-launch: Refusing to start: leg environment entry OPENROUTER_API_KEY is 60019 bytes, over the 60000-byte per-line cap — no leg launched\n');
  });
  it('the key-set check alone catches a line past the 64 KiB reader limit (every later key named)', () => {
    const f = tmpFile('run.env', `A=1\nBIG=${'q'.repeat(70_000)}\nGIT_TOKEN=${SECRET_VALUE}\n`);
    const r = guard('leg_env_guard_keys', ['docker-host-worker-launch', f, 'envfile']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('missing keys: BIG, GIT_TOKEN');
    expect(r.stderr).not.toContain(SECRET_VALUE);
    expect(r.stderr).not.toContain('qqqq');
  });
});

describe.skipIf(!CAPABLE)('B-1523 launch-context.sh: the allowlist', () => {
  const runCtx = (ctx: string, cwd: string) => {
    const ctxFile = tmpFile('context.json', ctx); // a file: a 300 KB environment string exceeds the exec limit
    const script = `source "${LAUNCH_CONTEXT}"; node() { if [ "$1" = fake/dist/bin/harmony.js ]; then cat "$TEST_CONTEXT_FILE"; else command node "$@"; fi; }; figma_launch_context >/dev/null && printf '%s' "$FIGMA_CONTEXT_B64"`;
    return spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { ...process.env, HARMONY_PLUGIN_DIR: 'fake', TEST_CONTEXT_FILE: ctxFile } });
  };
  it('is resolved from the script directory, not the cwd', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'b1523-cwd-'));
    const r = runCtx(JSON.stringify({ ...BIG_CONTEXT, state: 'reconnect' }), elsewhere);
    expect(r.status, r.stderr).toBe(0);
    const meta = JSON.parse(Buffer.from(r.stdout, 'base64').toString());
    expect(Object.keys(meta)).toEqual(['state', 'connections_enabled', 'workspace_id', 'generation', 'handle', 'library_file_key', 'working_file_key', 'access_expires_at', 'access_version', 'pat_version', 'library_map_version', 'library_refreshed_at', 'library_map_error']);
  });
  it('no connection encodes exactly the bytes it always did', () => {
    const r = runCtx('{"state":"disconnected"}', REPO);
    expect(r.stdout).toBe(Buffer.from('{"state":"disconnected","connections_enabled":false}').toString('base64'));
  });
});

if (!REAL_KUBECTL) {
  console.warn('B-1523: SKIPPING the real-kubectl reproduction — `kubectl` is not on PATH in this environment, so the stub stands in for it. CI or a machine with kubectl runs it.');
}
describe.skipIf(!CAPABLE)('B-1523 real kubectl reproduction', () => {
  it.skipIf(!REAL_KUBECTL)('kubectl drops an over-long env-file line and every later one, exits 0, and the guard catches it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b1523-kubectl-'));
    const f = join(dir, 'leg-secret.env');
    writeFileSync(f, `A=1\nBIG=${'y'.repeat(70_000)}\nGIT_TOKEN=t\n`);
    const r = spawnSync(REAL_KUBECTL, ['create', 'secret', 'generic', 's', '--namespace=default', `--from-env-file=${f}`, '--dry-run=client', '-o', 'json'], {
      encoding: 'utf8', env: { ...process.env, KUBECONFIG: join(dir, 'no-kubeconfig') },
    });
    expect(r.status, r.stderr).toBe(0);
    const keys = Object.keys(JSON.parse(r.stdout).data ?? {});
    expect(keys).not.toContain('GIT_TOKEN');
    const g = guard('leg_env_guard_keys', ['gke-worker-launch', f, 'envfile', 'secret-json'], r.stdout);
    expect(g.status).not.toBe(0);
    expect(g.stderr).toContain('GIT_TOKEN');
  });
});
