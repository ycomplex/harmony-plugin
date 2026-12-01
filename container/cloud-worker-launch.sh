#!/usr/bin/env bash
# B-754: Cloud Run job-execution LAUNCH wrapper.
#
# This is the "cloud" launch profile's launch template target. It exists so the conductor's
# scheduler/classify code (src/daemon/scheduler.ts, src/daemon/classify.ts) NEVER changes and NEVER
# parses stdout: the conductor still just runs a shell command to completion and reads its exit code.
# All Cloud Run CLI ambiguity is absorbed HERE.
#
# B-717 item 6 (accepted design c4c975bd, plan-gate correction 1): this wrapper is now spawned as a
# TRACKED CHILD PROCESS by the conductor's fire-and-track scheduler — it is itself the `TrackedLaunch`
# handle src/daemon/scheduler.ts's `running` map holds, so N of these can run fully in parallel. The
# `update`+`execute` pair below mutates ONE SHARED Cloud Run job definition non-atomically (see the
# comments at those call sites) — safe only inside a mutual-exclusion window, so this wrapper now
# acquires an mkdir-based lock BEFORE that pair and releases it IMMEDIATELY after `execute` returns
# an execution id (not after the execution completes) — the lock's held duration is the few seconds
# of `update`+`execute`-submission, never the multi-minute build itself. `execute` no longer carries
# `--wait` (there is no "submission returns an execution id" moment with `--wait` present — it blocks
# until the WHOLE execution completes); this wrapper resolves the execution via the existing
# conduction-id label lookup instead (polling briefly, taking the newest — B-713 retries reuse the
# same label), THEN releases the lock, THEN polls `executions describe` (unchanged, step 4 below)
# until the execution reaches a terminal state.
#
# B-717 REOPENED FIX (live concurrency test, 2026-08-04): dropping `--wait` alone did NOT bound the
# lock to "a few seconds" as designed — `execute` without `--wait` still blocks until the operation
# in progress (the execution actually STARTING) completes, and a cold start of the worker image
# takes 1.5-2.5 minutes. The lock was therefore held ~2.5 minutes in practice, and a peer wrapper hit
# the (then 60s) lock-wait timeout and dirty-exited waiting for it. Fixed by adding `--async` to the
# `execute` call (see the call site below) — genuinely returns as soon as submission is accepted, no
# more waiting for the execution to start — plus raising `LOCK_WAIT_TIMEOUT_S`'s default from 60 to
# 300 as belt-and-braces for any residual slow creation.
#
# Usage: cloud-worker-launch.sh <conduction_id> <ticket> [run_config_json] [model]
set -euo pipefail

CONDUCTION_ID="${1:?usage: cloud-worker-launch.sh <conduction_id> <ticket> [run_config_json] [model]}"
TICKET="${2:?usage: cloud-worker-launch.sh <conduction_id> <ticket> [run_config_json] [model]}"
# B-718: the conduction row's run_config seam value (src/daemon/scheduler.ts's templateVars ->
# {run_config_json}), forwarded here as a THIRD positional arg — replacing the hardcoded '{}' the
# mint invocation below used before this ticket. B-743: the conductor-driven value is now
# base64-encoded (scheduler.ts's runConfigJsonFor encodes UPSTREAM of this shell boundary, so a
# free-text run_config.note can never break this script's own single-quoted call site); this
# DEFAULT_RUN_CONFIG fallback stays raw JSON — the mint script's own --run-config handling
# (scripts/mint-installation-token.mjs's normalizeRunConfigJson) accepts either shape. Optional/
# absent (a manual invocation, or an older conductor build that doesn't render this template arg)
# falls back to '{}' byte-for-byte, same as today.
DEFAULT_RUN_CONFIG='{}'
RUN_CONFIG_JSON="${3:-$DEFAULT_RUN_CONFIG}"

# B-772: the conductor's resolved per-leg model (src/daemon/scheduler.ts's templateVars ->
# modelFor), forwarded here as a FOURTH positional arg — same "replaces a hardcoded default,
# optional/absent falls back cleanly" shape as RUN_CONFIG_JSON above. Unlike RUN_CONFIG_JSON,
# there is no non-empty default: an empty MODEL is itself a valid "nothing resolved" state
# (a manual invocation, or an older conductor build that doesn't render this template arg) — the
# mint invocation below and write_exec_env_file() forward it conditionally, only when non-empty.
MODEL="${4:-}"

# --- B-1076: which agent adapter this run launches — the SAME probe as docker-host-worker-launch.sh --
# A Codex run adds ONE per-execution env var (HARMONY_CODEX_AUTH_FILE, a PATH) and a pre-flight check
# that the job definition mounts the login-cache secret; any other run's gcloud calls are byte-for-byte
# what they were before. The login cache itself never passes through this script: on Cloud Run it is a
# Secret Manager secret mounted onto the JOB (container/README.md "Codex credential runbook", cloud).
CODEX_RUN=0
CODEX_AUTH_CONTAINER_PATH="/home/worker/.codex-auth-src/auth.json"   # provision.sh copies it into ~/.codex
CODEX_SECRET_MOUNT_DIR="/home/worker/.codex-auth-src"
# run_config arrives as base64 JSON from the conductor (or raw JSON from a manual invocation): accept both.
ADAPTER_PROBE="$(node -e 'let s=process.argv[1];try{JSON.parse(s)}catch{try{s=Buffer.from(s,"base64").toString("utf8")}catch{}}try{const a=JSON.parse(s).agent;process.stdout.write(a&&typeof a.adapter==="string"?a.adapter:"")}catch{}' "$RUN_CONFIG_JSON" 2>/dev/null || true)"
if [ "$ADAPTER_PROBE" = "codex" ]; then CODEX_RUN=1; fi
if [ "$CODEX_RUN" = "1" ]; then
  for CODEX_REFUSED_VAR in OPENAI_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN; do
    if [ -n "${!CODEX_REFUSED_VAR:-}" ]; then
      echo "cloud-worker-launch: Refusing to start: $CODEX_REFUSED_VAR is set in the launcher's environment — a Codex leg runs on the plan-included login cache only (B-934: no metered fallback)" >&2
      exit 1
    fi
  done
fi

: "${HARMONY_PLUGIN_DIR:?HARMONY_PLUGIN_DIR is required (checkout the mint script runs from, same knob the docker profile uses)}"

# --- Config knobs (B-711 "config not constants") ----------------------------------------------
# Every value below is an env var with an EXAMPLE default matching the harmony-conductor GCP
# project's already-completed one-time founder setup (accepted design pt.7). Override on the
# conductor host if your project/region/job/identity differ — never hardcode a live value here.
# B-800 AC4: profiles.cloud.gcloud_project in a per-deployment config, when present, is this
# deployment's default GCP project — read via `harmony config get` (best-effort; a missing
# HARMONY_PLUGIN_DIR or deployment config falls straight through to the "harmony-conductor"
# literal below, UNCHANGED from before this ticket). An explicit CLOUDSDK_CORE_PROJECT in this
# script's own environment always wins over both (the `:=` below only assigns when unset).
_b800_default_cloudsdk_project="harmony-conductor"
if [ -n "${HARMONY_PLUGIN_DIR:-}" ] && [ -f "$HARMONY_PLUGIN_DIR/dist/bin/harmony.js" ]; then
  _b800_config_project="$(node "$HARMONY_PLUGIN_DIR/dist/bin/harmony.js" config get profiles.cloud.gcloud_project 2>/dev/null || true)"
  [ -n "$_b800_config_project" ] && _b800_default_cloudsdk_project="$_b800_config_project"
fi
: "${CLOUDSDK_CORE_PROJECT:=$_b800_default_cloudsdk_project}"

# B-814: this deployment's ordered repo-set list, when configured — read the SAME way as
# profiles.cloud.gcloud_project just above (best-effort; a missing HARMONY_PLUGIN_DIR or deployment
# config just leaves this empty, and write_exec_env_file() below skips the var entirely, which is
# entrypoint.sh's feature-detect signal to fall back to the three-slot WEB_REPO/PLUGIN_REPO/
# WORKSPACE_REPO behavior — AC3, unchanged). `config get repos` already returns valid JSON
# (src/cli/commands/config.ts JSON.stringifys non-string values) — base64-encode it before it rides
# the exec-env-vars YAML file below, so embedded double quotes never have to survive naive
# printf-quoting (see write_exec_env_file()'s own comment at the HARMONY_REPOS_JSON line).
_b814_repos_json=""
if [ -n "${HARMONY_PLUGIN_DIR:-}" ] && [ -f "$HARMONY_PLUGIN_DIR/dist/bin/harmony.js" ]; then
  _b814_repos_json="$(node "$HARMONY_PLUGIN_DIR/dist/bin/harmony.js" config get repos 2>/dev/null || true)"
fi

# B-929 lever 2: which worker IMAGE this deployment's Cloud Run job runs — read the SAME best-effort
# way as profiles.cloud.gcloud_project and repos above. A missing HARMONY_PLUGIN_DIR, a missing
# deployment config, or an unset key all leave this EMPTY, and an empty value means the `gcloud run
# jobs update` call below passes NO --image at all — byte-identical to this script's behavior before
# this ticket, which never touched the job's image.
#
# Resolution rule (documented in container/README.md):
#   * a value containing "/" is already a fully-qualified image ref (registry/path[:tag]) and is
#     used VERBATIM — that is how you point at another project's registry, or pin a digest;
#   * a BARE name (the schema default 'harmony-build-env' is one) is resolved against this
#     deployment's own registry: $HARMONY_WORKER_IMAGE_REGISTRY, itself defaulting to the
#     Artifact Registry path container/cloudbuild.yaml's _IMAGE substitution publishes to,
#     with CLOUDSDK_CORE_PROJECT (resolved just above) as the project.
: "${HARMONY_WORKER_IMAGE_REGISTRY:=us-central1-docker.pkg.dev/$CLOUDSDK_CORE_PROJECT/harmony-workers}"
_b929_worker_image=""
if [ -n "${HARMONY_PLUGIN_DIR:-}" ] && [ -f "$HARMONY_PLUGIN_DIR/dist/bin/harmony.js" ]; then
  _b929_worker_image="$(node "$HARMONY_PLUGIN_DIR/dist/bin/harmony.js" config get worker_image 2>/dev/null || true)"
fi
WORKER_IMAGE_REF=""
if [ -n "$_b929_worker_image" ]; then
  case "$_b929_worker_image" in
    */*) WORKER_IMAGE_REF="$_b929_worker_image" ;;
    *)   WORKER_IMAGE_REF="$HARMONY_WORKER_IMAGE_REGISTRY/$_b929_worker_image" ;;
  esac
fi
# --- end B-929 worker-image resolution ---------------------------------------------------------
: "${CLOUDSDK_CORE_ACCOUNT:=harmony-daemon@harmony-conductor.iam.gserviceaccount.com}"
: "${HARMONY_CLOUD_RUN_REGION:=us-central1}"
: "${HARMONY_CLOUD_RUN_JOB:=harmony-build-worker}"

# B-788: the fixed root a HOST step statically mounts a GCS bucket at (Cloud Run native gcsfuse
# volume mount, on the job definition) — the fallback transcript-persistence mechanism, since
# per-execution mount-sub-path overriding is not available on Cloud Run. write_exec_env_file()
# below forwards this into the per-execution env file as HARMONY_TRANSCRIPT_MOUNT_ROOT (no _GCS_ —
# deliberately different names: this knob names the MECHANISM, the consumed var doesn't), which
# entrypoint.sh reads to symlink the per-conduction subtree
# ($HARMONY_TRANSCRIPT_MOUNT_ROOT/<ticket-visual-id>/<conduction-id>/{projects,logs}) onto the
# fixed $HOME/.claude/{projects,logs} paths. The HOST checklist item that creates the bucket + wires
# the job's volume mount must use this SAME path as the mount destination.
: "${HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT:=/mnt/harmony-transcripts}"
export CLOUDSDK_CORE_PROJECT CLOUDSDK_CORE_ACCOUNT

# --- B-1178: which model provider the Codex offer runs on. openai (and every non-Codex run) changes
# nothing below. Another provider runs on its API key: the JOB must bind <ENV_KEY> from the Secret Manager
# secret harmony-provider-<name>-key (`--update-secrets`), and the leg gets HARMONY_CODEX_PROVIDER instead of
# the login-cache path. Checked before anything is minted, locked, updated or executed.
CODEX_PROVIDER="openai"
CODEX_PROVIDER_ENV_KEY=""
CODEX_PROVIDER_SECRET=""
# Set when an OpenAI Codex leg runs on a job that ALSO binds a provider key (every execution sees the job's
# secret env): the leg is told it is an openai one, so its credential check ignores that key.
CODEX_PROVIDER_DECLARED=""
if [ "$CODEX_RUN" = "1" ]; then
  # shellcheck source=codex-provider-launch.sh
  . "$(dirname "${BASH_SOURCE[0]}")/codex-provider-launch.sh"
  codex_provider_context cloud-worker-launch "$MODEL" "no execution started"
fi

# --- B-1076: a Codex run needs the login-cache secret mounted on the JOB definition. ---------------
# Checked BEFORE anything is minted, locked, updated or executed: without the mount the worker's
# `harmony agent render` refuses after a full cold start, so refusing here costs nothing. The parse is
# best-effort over `gcloud run jobs describe --format=json` (a secret volume whose mount path is the
# copy-in source dir); a describe that fails is also a refusal — the mount cannot be confirmed.
. "$(dirname "${BASH_SOURCE[0]}")/codex-token-launch.sh"
codex_token_context

if [ "$CODEX_RUN" = "1" ]; then
  set +e
  JOB_DESCRIBE_JSON="$(gcloud run jobs describe "$HARMONY_CLOUD_RUN_JOB" --region="$HARMONY_CLOUD_RUN_REGION" --format=json 2>/dev/null)"
  JOB_DESCRIBE_EXIT=$?
  set -e
  if [ "$JOB_DESCRIBE_EXIT" -ne 0 ]; then
    echo "cloud-worker-launch: Refusing to start: this run selects the codex adapter and 'gcloud run jobs describe $HARMONY_CLOUD_RUN_JOB' failed (exit $JOB_DESCRIBE_EXIT), so the login-cache secret mount cannot be confirmed — no execution started" >&2
    exit 1
  fi
  # B-1178: the job's secret-bound env, as "<ENV>=<secret>" lines (names only; a literal value is never read).
  JOB_SECRET_ENV="$(printf '%s' "$JOB_DESCRIBE_JSON" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const out=[];try{const j=JSON.parse(d);const ps=((((j.spec||{}).template||{}).spec||{}).template||{}).spec||{};for(const c of ps.containers||[])for(const e of c.env||[]){const r=e&&e.valueFrom&&e.valueFrom.secretKeyRef;if(r&&typeof e.name==="string"&&typeof r.name==="string")out.push(e.name+"="+r.name)}}catch{}process.stdout.write(out.join("\n"))})' 2>/dev/null || true)"
  if [ "$CODEX_PROVIDER" != "openai" ]; then
    if ! printf '%s\n' "$JOB_SECRET_ENV" | grep -qxF "$CODEX_PROVIDER_ENV_KEY=$CODEX_PROVIDER_SECRET"; then
      echo "cloud-worker-launch: Refusing to start: this run's model is served by provider '$CODEX_PROVIDER' but Cloud Run job $HARMONY_CLOUD_RUN_JOB does not bind $CODEX_PROVIDER_ENV_KEY from secret $CODEX_PROVIDER_SECRET — run 'gcloud run jobs update $HARMONY_CLOUD_RUN_JOB --update-secrets=$CODEX_PROVIDER_ENV_KEY=$CODEX_PROVIDER_SECRET:latest' (container/README.md \"Provider API key runbook\", Cloud). No execution started" >&2
      exit 1
    fi
  elif [ "$CODEX_TOKEN_ONLY" = 1 ]; then
    # The founder must remove the full-login volume before enabling the new path.
    LEGACY_CODEX_SECRET=harmony-codex-auth
    if printf '%s' "$JOB_DESCRIBE_JSON" | grep -q "$LEGACY_CODEX_SECRET"; then
      echo "codex-login-configuration-missing: remove the legacy login mount before token-only delivery" >&2
      exit 1
    fi
  else
    SECRET_MOUNTED="$(printf '%s' "$JOB_DESCRIBE_JSON" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let ok=false;try{const j=JSON.parse(d);const t=(((j.spec||{}).template||{}).spec||{}).template||{};const ps=t.spec||{};const secretVols=new Set((ps.volumes||[]).filter(v=>v&&v.secret).map(v=>v.name));for(const c of ps.containers||[])for(const m of c.volumeMounts||[])if(m&&secretVols.has(m.name)&&String(m.mountPath).replace(/\/+$/,"")===process.argv[1])ok=true}catch{}process.stdout.write(ok?"yes":"no")})' "$CODEX_SECRET_MOUNT_DIR" 2>/dev/null || true)"
    if [ "$SECRET_MOUNTED" != "yes" ]; then
      echo "cloud-worker-launch: Refusing to start: this run selects the codex adapter but Cloud Run job $HARMONY_CLOUD_RUN_JOB has no secret volume mounted at $CODEX_SECRET_MOUNT_DIR — mount the login-cache secret first (container/README.md \"Codex credential runbook\", Cloud). No execution started" >&2
      exit 1
    fi
    if printf '%s\n' "$JOB_SECRET_ENV" | grep -q '=harmony-provider-.*-key$'; then CODEX_PROVIDER_DECLARED="openai"; fi
  fi
fi

# B-717 item 6 / plan-gate correction 3: the lock directory is SHARED across every concurrent
# wrapper invocation on THIS conductor host (it narrows the update+execute race against the one shared
# Cloud Run job definition, not a per-conduction resource) — deliberately NOT under RUN_DIR. A fresh
# TMPDIR per host is fine; override HARMONY_CLOUD_LAUNCH_LOCK_DIR if the host needs a different path.
: "${HARMONY_CLOUD_LAUNCH_LOCK_DIR:=${TMPDIR:-/tmp}/harmony-cloud-worker-launch.lock}"
LOCK_DIR="$HARMONY_CLOUD_LAUNCH_LOCK_DIR"
LOCK_WAIT_TIMEOUT_S="${HARMONY_CLOUD_LAUNCH_LOCK_TIMEOUT_S:-300}"
LOCK_POLL_S=1

# B-717 / plan-gate correction 3: release via an EXIT trap (crash-safety — a killed wrapper must not
# leave the lock held forever) AND explicitly the moment the execution exists (see call site below,
# well before this trap would otherwise fire) — both call sites share this one function.
#
# B-717 revising-building fix: release is PID-ownership-guarded, not an unconditional `rm -rf`. The
# unconditional form raced: wrapper A's explicit release could be followed by wrapper B legitimately
# `mkdir`ing the now-free $LOCK_DIR and starting its own critical section BEFORE A's EXIT trap fires
# minutes later — A's trap then `rm -rf`'d the directory again, deleting B's lock out from under it,
# and a third wrapper C could acquire mid-B's-critical-section and clobber B's `update` right before
# B's `execute` submits (the exact cross-contamination the lock exists to prevent). Only the process
# whose PID matches the stamp `acquire_lock` wrote (`echo $$ > "$LOCK_DIR/pid"`) may remove it — a
# non-matching stamp means someone else now legitimately holds the lock, so this is a no-op instead.
release_lock() {
  local holder_pid
  holder_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ "$holder_pid" = "$$" ]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
}
trap release_lock EXIT

acquire_lock() {
  local waited=0
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    # Stamped with the holder's PID (below) — a lock left by a wrapper process that no longer
    # exists is STALE, not contended; break it rather than wait out the full timeout.
    local holder_pid
    holder_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -n "$holder_pid" ] && ! kill -0 "$holder_pid" 2>/dev/null; then
      echo "cloud-worker-launch: breaking a stale launch lock held by dead pid $holder_pid" >&2
      rm -rf "$LOCK_DIR"
      continue
    fi
    if [ "$waited" -ge "$LOCK_WAIT_TIMEOUT_S" ]; then
      # BOUNDED wait, fails LOUD: the conductor's own retry ladder (dirty-exit, exponential backoff —
      # src/daemon/scheduler.ts) owns recovery from here; this script adds no new recovery logic.
      echo "cloud-worker-launch: timed out after ${LOCK_WAIT_TIMEOUT_S}s waiting for the launch lock — treating as a dirty exit" >&2
      exit 1
    fi
    sleep "$LOCK_POLL_S"
    waited=$((waited + LOCK_POLL_S))
  done
  echo $$ > "$LOCK_DIR/pid"
}

RUN_DIR="$HOME/.harmony-conductions/$TICKET/$CONDUCTION_ID"
mkdir -p "$RUN_DIR"

ENV_FILE="$RUN_DIR/run.env"           # per-run minted GIT_TOKEN, same lifetime/shape as B-732
EXEC_ENV_FILE="$RUN_DIR/exec-env-vars.yaml"  # per-EXECUTE-call file, deleted right after use

# 1. Mint a fresh per-run GitHub App installation token (B-732 mechanism, unchanged). Deliberately
#    OUTSIDE the launch lock — minting is per-conduction (its own RUN_DIR), not a shared-resource
#    mutation, and there is no reason to serialize it against other conductions' launches.
#    B-726 followup (2026-08-04 live probe): this call used to be made WITHOUT --base, on the
#    (wrong) assumption that there was no static secrets file to merge on the cloud path. That
#    omission was the actual root cause of B-726's ack flag never reaching the cloud container:
#    the minted env-file only ever carried GIT_TOKEN, so the HARMONY_PLUGIN_POSTURE (formerly
#    HARMONY_ACK_PLUGIN_AHEAD_OF_PROD, collapsed into the single posture var by B-803) acquisition
#    below had nothing to read. Now minted WITH --base "$HOME/.harmony-container.env",
#    matching the local docker profile's launch template exactly (see
#    container/daemon-profile.example.json's `launch` field) — that static file is where the ack
#    flag actually lives on this host, same as the docker profile.
# B-772 hotfix: the expansion below uses `${ARR[@]+"${ARR[@]}"}`, NOT a bare `"${ARR[@]}"`.
# On bash 4.4+ expanding an EMPTY array under `set -u` is legal; on bash 3.2 — which macOS still
# ships, and which the conductor host runs — it trips nounset with "MINT_MODEL_FLAG[@]: unbound
# variable" and kills the launch before the worker ever starts. This script runs on the CONDUCTOR
# HOST (unlike provision.sh, which runs inside the Linux container), so it must be bash-3.2 safe.
# Regression: 2026-08-27, first launch after B-772 merged parked B-773 with no work done.
# B-772: --model is appended ONLY when MODEL is non-empty — mirrors the mint script's own
# tolerant contract (scripts/mint-installation-token.mjs's composeModelLine treats an empty
# string identically to an absent flag), but this wrapper stays explicit about the omission
# rather than relying on that tolerance.
MINT_MODEL_FLAG=()
if [ -n "$MODEL" ]; then
  MINT_MODEL_FLAG=(--model "$MODEL")
fi
node "$HARMONY_PLUGIN_DIR/scripts/mint-installation-token.mjs" --base "$HOME/.harmony-container.env" --out "$ENV_FILE" --conduction-id "$CONDUCTION_ID" --run-config "$RUN_CONFIG_JSON" ${MINT_MODEL_FLAG[@]+"${MINT_MODEL_FLAG[@]}"}

GIT_TOKEN="$(grep -m1 '^GIT_TOKEN=' "$ENV_FILE" | cut -d= -f2-)"
if [ -z "$GIT_TOKEN" ]; then
  echo "cloud-worker-launch: minted env-file at $ENV_FILE carries no GIT_TOKEN" >&2
  exit 1
fi

# B-726 followup / B-803: now sourced from the SAME minted env-file as GIT_TOKEN above (which
# merges $HOME/.harmony-container.env via --base), read the same way (grep + cut). Deliberately NO
# non-empty check here, unlike GIT_TOKEN: an unset/empty (or bare, unacknowledged) posture must
# still fail closed downstream in provision.sh's ref/target fidelity guard, so this is allowed to
# come through empty.
HARMONY_PLUGIN_POSTURE="$(grep -m1 '^HARMONY_PLUGIN_POSTURE=' "$ENV_FILE" | cut -d= -f2- || true)"

# B-1478: where the leg takes the plugin from (.harmony/conductor.json's plugin_source / plugin_release.base_url,
# merged into the base env and minted into the SAME $ENV_FILE). Read the same grep+cut way; absent = the clone,
# exactly as before, and write_exec_env_file() below then forwards nothing.
HARMONY_PLUGIN_SOURCE="$(grep -m1 '^HARMONY_PLUGIN_SOURCE=' "$ENV_FILE" | cut -d= -f2- || true)"
HARMONY_PLUGIN_RELEASE_URL="$(grep -m1 '^HARMONY_PLUGIN_RELEASE_URL=' "$ENV_FILE" | cut -d= -f2- || true)"

# B-846: run-config seam — HARMONY_RUN_CONFIG_JSON is written into the SAME minted $ENV_FILE as
# GIT_TOKEN/HARMONY_PLUGIN_POSTURE above (this profile's mint invocation passes --run-config with no
# --run-config-path, so mint-installation-token.mjs takes the inline-delivery branch — see
# composeRunConfigInlineLine there). Read the same grep+cut way, no non-empty check (mirrors
# HARMONY_PLUGIN_POSTURE's own convention): an absent value just means write_exec_env_file() below
# skips forwarding it, the same fail-soft shape.
HARMONY_RUN_CONFIG_JSON="$(grep -m1 '^HARMONY_RUN_CONFIG_JSON=' "$ENV_FILE" | cut -d= -f2- || true)"

# B-772: model seam — HARMONY_MODEL is written into the SAME minted $ENV_FILE as GIT_TOKEN/
# HARMONY_PLUGIN_POSTURE/HARMONY_RUN_CONFIG_JSON above (this profile's mint invocation passes
# --model "$MODEL" above, conditionally). Read the same grep+cut way, no non-empty check
# (mirrors HARMONY_RUN_CONFIG_JSON's own convention): an absent value just means
# write_exec_env_file() below skips forwarding it, the same fail-soft shape.
HARMONY_MODEL="$(grep -m1 '^HARMONY_MODEL=' "$ENV_FILE" | cut -d= -f2- || true)"

# B-963: credential-horizon seam — GIT_TOKEN_EXPIRES_AT is written into the SAME minted $ENV_FILE
# as GIT_TOKEN/HARMONY_PLUGIN_POSTURE/HARMONY_RUN_CONFIG_JSON/HARMONY_MODEL above (mint-installation-
# token.mjs's composeTokenExpiryLine, from the mint response's own `expires_at`). Read the same
# grep+cut way, no non-empty check (mirrors HARMONY_MODEL's own convention): an absent value just
# means write_exec_env_file() below skips forwarding it, the same fail-soft shape — this is the
# cloud profile's half of the fix; local docker and docker-host already forward the whole minted
# env-file via --env-file and need no equivalent change.
GIT_TOKEN_EXPIRES_AT="$(grep -m1 '^GIT_TOKEN_EXPIRES_AT=' "$ENV_FILE" | cut -d= -f2- || true)"

# B-1020: leg seam — HARMONY_LEG is written into the SAME minted $ENV_FILE as GIT_TOKEN/
# HARMONY_PLUGIN_POSTURE/HARMONY_RUN_CONFIG_JSON/HARMONY_MODEL above (the mint script resolves it
# from its own inherited HARMONY_LEG env var — set by the conductor's fireLaunch as a per-call `env`
# option on the exec() that ultimately runs this script, per src/daemon/scheduler.ts). This wrapper
# itself never computes a leg number; it only forwards what the mint script already wrote. Read the
# same grep+cut way, no non-empty check (mirrors HARMONY_MODEL's own convention): an absent value
# just means write_exec_env_file() below skips forwarding it, the same fail-soft shape.
HARMONY_LEG="$(grep -m1 '^HARMONY_LEG=' "$ENV_FILE" | cut -d= -f2- || true)"

# B-1149: forced-refusal test hook — an optional, inert-when-unset pass-through of the LAUNCHER's own
# HARMONY_TEST_FORCE_REFUSAL (the mint script never writes it). Only the exact values `quota` and
# `rate-limit` are accepted; anything else (including empty) is dropped, so write_exec_env_file() below
# emits nothing and the launch is byte-identical. See docs/agent-adapter-contract.md.
case "${HARMONY_TEST_FORCE_REFUSAL:-}" in
  quota|rate-limit) FORCE_REFUSAL="$HARMONY_TEST_FORCE_REFUSAL" ;;
  *) FORCE_REFUSAL="" ;;
esac

# 2. Compose the per-execution env-vars FILE. A small, isolated function on purpose — see the
#    CONFIRMED note inside it (round 3: the flag/format question this note originally raised is now
#    resolved by a live check, see below).
write_exec_env_file() {
  # CONFIRMED (2026-08-03, live `gcloud run jobs execute --help` check): `gcloud run jobs execute`
  # has NO file-based env-vars flag at all — the previously-assumed `--update-env-vars-file` does not
  # exist on `execute`. `--help` only offers the inline `--update-env-vars` (KEY=VALUE form) merge-override
  # form there (gcloud's own documented wording: it merges into, rather than replaces, the job's
  # existing literal env set). The file-based form (`--env-vars-file`) exists only on
  # `gcloud run jobs update`. This function's output is therefore consumed by an `update` call that
  # must run BEFORE `execute` (see the call sites below), not by `execute` directly.
  #
  # Deliberately NOT using the inline `--update-env-vars` merge-override for GIT_TOKEN even though it
  # exists: this ticket's own test suite requires GIT_TOKEN never appear on the command line, so
  # GIT_TOKEN stays file-based via `update --env-vars-file`. Whether the inline merge-override form on
  # `execute` could later carry the two non-secret scalars (CONDUCTION_ID, TICKET) instead is
  # unresolved and not adopted here.
  #
  # CONFIRMED (2026-08-03, live smoke probe): the minted token still lands in the job/execution spec
  # metadata either way — inline or file form. The file-based route's real benefit was never keeping
  # the token out of the spec; it keeps the token off THIS conductor host's argv/process list (`ps`,
  # shell history), which it still does.
  local file="$1"
  ( umask 077
    {
      printf 'CONDUCTION_ID: "%s"\n' "$CONDUCTION_ID"
      printf 'TICKET: "%s"\n' "$TICKET"
      printf 'GIT_TOKEN: "%s"\n' "$GIT_TOKEN"
      # B-788: unconditional (unlike HARMONY_PLUGIN_POSTURE/HARMONY_REPOS_JSON below) — transcript
      # persistence is always-on for cloud, not an opt-in deployment feature. Forwards this
      # wrapper's HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT knob (declared in the config-knobs section
      # above) into the per-execution env file under the name entrypoint.sh actually reads
      # (HARMONY_TRANSCRIPT_MOUNT_ROOT — see that file's own B-788 comment for the fixed
      # <bucket>/<ticket-visual-id>/<conduction-id>/{projects,logs} path scheme it symlinks onto).
      printf 'HARMONY_TRANSCRIPT_MOUNT_ROOT: "%s"\n' "$HARMONY_TRANSCRIPT_GCS_MOUNT_ROOT"
      # B-726 followup / B-803: `update --env-vars-file` REPLACES the job's entire literal env-var
      # set (see the block comment above this function), so HARMONY_PLUGIN_POSTURE (the single
      # posture knob B-803 collapsed HARMONY_ACK_PLUGIN_AHEAD_OF_PROD + PLUGIN_REF into) has no
      # other channel to reach the cloud container's provision.sh ref/target fidelity check (the
      # guard B-726 itself added, now re-keyed onto this one var). This is now a local shell
      # variable populated from the minted env-file above (via `mint-installation-token.mjs --base
      # "$HOME/.harmony-container.env"`), NOT inherited from this wrapper's own invoking
      # environment (the conductor host process) — forward it only when set — an unset posture must
      # still fail closed exactly as provision.sh intends (defaulting to "main", unacknowledged), so
      # this is deliberately conditional, never unconditional.
      if [ -n "${HARMONY_PLUGIN_POSTURE:-}" ]; then
        printf 'HARMONY_PLUGIN_POSTURE: "%s"\n' "$HARMONY_PLUGIN_POSTURE"
      fi
      # B-1478: the plugin source and the release endpoint, forwarded ONLY when set (the same conditional
      # convention as HARMONY_PLUGIN_POSTURE): absent, the leg clones exactly as before. Each is forwarded only
      # when it holds plain URL characters, so the value can never break this quoted YAML line; anything else
      # is dropped and the leg's entrypoint falls back to the clone, saying why.
      if [[ "${HARMONY_PLUGIN_SOURCE:-}" =~ ^[A-Za-z0-9_-]+$ ]]; then
        printf 'HARMONY_PLUGIN_SOURCE: "%s"\n' "$HARMONY_PLUGIN_SOURCE"
      fi
      if [[ "${HARMONY_PLUGIN_RELEASE_URL:-}" =~ ^[A-Za-z0-9._~:/%@-]+$ ]]; then
        printf 'HARMONY_PLUGIN_RELEASE_URL: "%s"\n' "$HARMONY_PLUGIN_RELEASE_URL"
      fi
      # B-814: this deployment's ordered repos[] list, forwarded ONLY when the host's deployment
      # config actually declares one (the same conditional-forward convention as
      # HARMONY_PLUGIN_POSTURE above — most deployments still have no `repos` section, and must fall
      # straight through to entrypoint.sh's unchanged three-slot behavior, AC3). Base64-encoded (see
      # the _b814_repos_json comment above and serializeReposSection() in
      # scripts/mint-installation-token.mjs) so the value's alphabet (A-Za-z0-9+/=) is always safe to
      # embed inside this quoted YAML line — the raw JSON `config get repos` returns would carry
      # embedded double quotes that a naive printf 'X: "%s"\n' "$json" here would NOT escape.
      if [ -n "${_b814_repos_json:-}" ]; then
        _b814_repos_json_b64="$(printf '%s' "$_b814_repos_json" | base64 | tr -d '\n')"
        printf 'HARMONY_REPOS_JSON: "%s"\n' "$_b814_repos_json_b64"
      fi
      # B-846: run-config seam — forwarded ONLY when the mint script actually wrote one (see the
      # HARMONY_RUN_CONFIG_JSON acquisition above; same conditional-forward convention as
      # HARMONY_PLUGIN_POSTURE/HARMONY_REPOS_JSON). Already base64-encoded by
      # composeRunConfigInlineLine() in mint-installation-token.mjs, so — same reasoning as
      # HARMONY_REPOS_JSON above — this value's alphabet is always safe to embed inside this quoted
      # YAML line unescaped.
      if [ -n "${HARMONY_RUN_CONFIG_JSON:-}" ]; then
        printf 'HARMONY_RUN_CONFIG_JSON: "%s"\n' "$HARMONY_RUN_CONFIG_JSON"
      fi
      # B-772: model seam — forwarded ONLY when the mint script actually wrote one (see the
      # HARMONY_MODEL acquisition above; same conditional-forward convention as
      # HARMONY_PLUGIN_POSTURE/HARMONY_RUN_CONFIG_JSON above). No base64-encoding needed — a
      # model alias string (e.g. claude-sonnet-5) has no characters that would break a quoted
      # YAML value, unlike the JSON blobs the other two forwards handle.
      if [ -n "${HARMONY_MODEL:-}" ]; then
        printf 'HARMONY_MODEL: "%s"\n' "$HARMONY_MODEL"
      fi
      # B-963: credential-horizon seam — forwarded ONLY when the mint script actually wrote one
      # (see the GIT_TOKEN_EXPIRES_AT acquisition above; same conditional-forward convention as
      # HARMONY_PLUGIN_POSTURE/HARMONY_RUN_CONFIG_JSON/HARMONY_MODEL above). No base64-encoding
      # needed — an ISO-8601 timestamp has no characters that would break a quoted YAML value.
      if [ -n "${GIT_TOKEN_EXPIRES_AT:-}" ]; then
        printf 'GIT_TOKEN_EXPIRES_AT: "%s"\n' "$GIT_TOKEN_EXPIRES_AT"
      fi
      # B-1020: leg seam — forwarded ONLY when the mint script actually wrote one (see the
      # HARMONY_LEG acquisition above; same conditional-forward convention as HARMONY_MODEL above).
      # No base64-encoding needed — a leg number has no characters that would break a quoted YAML
      # value.
      if [ -n "${HARMONY_LEG:-}" ]; then
        printf 'HARMONY_LEG: "%s"\n' "$HARMONY_LEG"
      fi
      # B-1149: forced-refusal test hook — only when validated above (quota | rate-limit).
      if [ -n "${FORCE_REFUSAL:-}" ]; then
        printf 'HARMONY_TEST_FORCE_REFUSAL: "%s"\n' "$FORCE_REFUSAL"
      fi
      # B-846: HARMONY_CONDUCTION_ID — the plain (not HARMONY_-prefixed) conduction id every
      # run-config-aware worker reads via src/config/run-config.ts's getConductionId(). An
      # ADDITIONAL var, deliberately NOT a replacement for the CONDUCTION_ID line above
      # (entrypoint.sh's own pre-existing, differently-purposed transcript-mount var, B-788) — reused
      # directly from this wrapper's own $CONDUCTION_ID positional arg (the exact value
      # mint-installation-token.mjs was given via --conduction-id), so no extra read from $ENV_FILE
      # is needed here.
      if [ -n "${CONDUCTION_ID:-}" ]; then
        printf 'HARMONY_CONDUCTION_ID: "%s"\n' "$CONDUCTION_ID"
      fi
      # B-1076: a Codex leg's login-cache PATH (never the secret) — the job's secret volume puts the file
      # there; provision.sh's `harmony agent render` copies it into ~/.codex.
      # B-1178: a provider leg gets its provider's NAME instead (its key is the job's secret env).
      if [ "${CODEX_TOKEN_ONLY:-0}" = 1 ]; then
        codex_token_exec_env
      elif [ "${CODEX_RUN:-0}" = "1" ] && [ "${CODEX_PROVIDER:-openai}" = "openai" ]; then
        printf 'HARMONY_CODEX_AUTH_FILE: "%s"\n' "$CODEX_AUTH_CONTAINER_PATH"
      fi
      if [ "${CODEX_RUN:-0}" = "1" ] && [ "${CODEX_PROVIDER:-openai}" != "openai" ]; then
        printf 'HARMONY_CODEX_PROVIDER: "%s"\n' "$CODEX_PROVIDER"
      elif [ -n "${CODEX_PROVIDER_DECLARED:-}" ]; then
        printf 'HARMONY_CODEX_PROVIDER: "%s"\n' "$CODEX_PROVIDER_DECLARED"
      fi
    } > "$file"
  )
  chmod 600 "$file"
}
write_exec_env_file "$EXEC_ENV_FILE"

# B-717 item 6: acquire the shared launch lock NOW — right before the two non-atomic calls that
# mutate the shared job definition, narrowing the critical section to exactly that pair (plus the
# execution-id resolve immediately after) rather than the whole multi-minute build.
acquire_lock

# 3a. Push the per-execution env vars onto the JOB DEFINITION FIRST. `gcloud run jobs execute` has no
#     file-based env-vars flag (CONFIRMED via a live `gcloud run jobs execute --help` check,
#     2026-08-03 — see write_exec_env_file() above); the file-based form is `--env-vars-file` on
#     `gcloud run jobs update`, so that must run before `execute` can pick the values up.
#
#     This same `update` call also carries `--update-labels="conduction-id=$CONDUCTION_ID"`, for the
#     same reason: CONFIRMED (2026-08-03, live `gcloud run jobs execute --help` check) that `execute`
#     has NO `--labels` flag at all (an earlier version of this script wrongly passed one there, which
#     killed every launch on an unknown-flag error). `update` is the only call site that CAN set the
#     label, and the label on the JOB DEFINITION propagates to the execution: CONFIRMED live that the
#     execution's own `metadata.labels` carries the job's `conduction-id` label, so reap's
#     `metadata.labels.conduction-id=…` filter (container/cloud-worker-reap.sh) still finds it — see
#     the note at the `execute` call site below.
#
#     `--env-vars-file` REPLACES the job's ENTIRE literal env-var set — it is not a merge. Every
#     per-leg literal env var (GIT_TOKEN, CONDUCTION_ID, TICKET) must therefore ride this ONE file,
#     and the job definition must otherwise carry NO other literal env vars, or this call would wipe
#     them. Standing secrets (HARMONY_API_TOKEN, CLAUDE_CODE_OAUTH_TOKEN) stay as `--set-secrets`
#     bindings, which are a separate mechanism from literal env vars and are untouched by this call
#     (there's a separate `--clear-secrets` flag if secret bindings ever need clearing — not used
#     here).
#
# B-717 (accepted design c4c975bd pt.6, plan-gate correction 1 — RESOLVED): `update --env-vars-file`
# mutates (replaces) the Cloud Run JOB DEFINITION itself before the `execute` call immediately below
# reads that same job definition to launch the execution — TWO non-atomic gcloud calls against one
# shared job definition. B-717 resolves the race this created (once the conductor stopped being
# strictly serial) with the mkdir-based lock acquired immediately above: both calls, and the
# execution-id resolve after them, run inside its critical section — see acquire_lock/release_lock.
#
# B-929: this same call now also carries --image, when (and only when) a deployment config resolved
# a worker_image (see WORKER_IMAGE_REF above). Deliberately NO new gcloud call and no new race: this
# `update` already runs inside B-717's launch lock, already mutates the job definition, and the
# `execute` immediately below already reads that same definition. A deployment with no config
# resolves an empty ref and the flag is omitted entirely, leaving the job's image exactly as the
# founder's one-time `gcloud run jobs create` set it.
#
# CARRIED UNPROVEN (B-929, no gcloud in the build environment): whether Cloud Run RE-RESOLVES a
# moving TAG on `jobs update --image` or pins the digest it resolved at update time. It does not
# matter for the config lever (a changed worker_image is a different ref, so update always moves the
# job), but it IS what tier (a) of the rollback ladder in container/README.md rests on — hence that
# tier being documented as unverified.
B929_IMAGE_FLAG=()
if [ -n "$WORKER_IMAGE_REF" ]; then
  B929_IMAGE_FLAG=(--image="$WORKER_IMAGE_REF")
  echo "cloud-worker-launch: worker image $WORKER_IMAGE_REF (deployment config worker_image=$_b929_worker_image)" >&2
fi
. "$(dirname "${BASH_SOURCE[0]}")/figma/launch-context.sh"
figma_launch_context
printf 'HARMONY_FIGMA_CONTEXT_B64: "%s"\n' "$FIGMA_CONTEXT_B64" >> "$EXEC_ENV_FILE"
# B-1523: the env-vars YAML is complete (the line above is its last write); refuse it before the one gcloud call
# that consumes it if a value is over Cloud Run's 32 KB per-variable limit or a written key would not parse.
# A refusal names the key and its byte count, never the value; the EXIT trap releases the launch lock.
# shellcheck source=leg-env-guard.sh
. "$(dirname "${BASH_SOURCE[0]}")/leg-env-guard.sh"
if ! leg_env_guard_cap cloud-worker-launch "$EXEC_ENV_FILE" yaml 32000 \
  || ! leg_env_guard_keys cloud-worker-launch "$EXEC_ENV_FILE" yaml; then
  rm -f "$EXEC_ENV_FILE"
  exit 1
fi
FIGMA_BINDINGS=(--remove-secrets=/secrets/figma/access-token,/secrets/figma/pat)
if [ -n "$FIGMA_ACCESS_REF" ]; then
  FIGMA_ACCESS_NAME="$(printf '%s' "$FIGMA_ACCESS_REF" | cut -d/ -f4)"
  FIGMA_PAT_NAME="$(printf '%s' "$FIGMA_PAT_REF" | cut -d/ -f4)"
  FIGMA_BINDINGS=(--update-secrets="/secrets/figma/access-token=$FIGMA_ACCESS_NAME:${FIGMA_ACCESS_REF##*/},/secrets/figma/pat=$FIGMA_PAT_NAME:${FIGMA_PAT_REF##*/}")
fi
gcloud run jobs update "$HARMONY_CLOUD_RUN_JOB" \
  "${FIGMA_BINDINGS[@]}" \
  --region="$HARMONY_CLOUD_RUN_REGION" \
  --env-vars-file="$EXEC_ENV_FILE" \
  "${B929_IMAGE_FLAG[@]}" \
  --update-labels="conduction-id=$CONDUCTION_ID"

# 3b. Fire the job execution WITHOUT --wait (B-717 plan-gate correction 1) AND WITH --async (B-717
#     reopened fix, live concurrency test 2026-08-04): `execute --wait` is a single blocking call
#     with no "submission returns an execution id" moment. But dropping `--wait` alone was NOT
#     enough — `execute` without `--wait` still blocks until the operation in progress (the
#     execution actually STARTING) completes, and a cold start of the worker image takes 1.5-2.5
#     minutes, not the "few seconds" the launch lock (acquire_lock/release_lock above) was designed
#     to be held for. A peer wrapper hit the lock's wait timeout and dirty-exited while this call was
#     still blocked. `--async` (CONFIRMED present on `gcloud run jobs execute --help`: "Return
#     immediately, without waiting for the operation in progress to complete.") fixes this: the lock
#     is now held only for the `update`+`execute`-submission round trip, genuinely a few seconds. Env
#     vars/labels are snapshotted at job-execute time regardless of `--async`, and this wrapper
#     already resolves the execution afterward via the conduction-id label lookup (below) rather than
#     parsing `execute`'s own output, so no other logic here needs to change.
#     `gcloud run jobs execute` has no `--labels` flag (CONFIRMED live, 2026-08-03 — see the `update`
#     call site above); the execution is instead found via the `conduction-id` label the `update`
#     call above just set on the JOB DEFINITION, which the execution inherits (CONFIRMED live) into
#     its own `metadata.labels` — no caller-assigned name needed (Cloud Run assigns the execution
#     name/ID itself). This launches with the env vars the `update` call immediately above just
#     pushed onto the job definition, too.
#
# `execute`'s OWN submit-time exit code is not the classification signal here (unchanged rationale
# from the old `--wait` form — see step 4's authoritative post-hoc read, which this wrapper always
# falls through to regardless of what happens at submission).
# B-754 fix (2026-08-03): execute fired with NO container args, so the entrypoint's no-arg
# default silently exited 0, no work done. `--args` CONFIRMED live (2026-08-03) on `execute`; the
# comma splits the two positional args (`headless`, prompt) — spaces inside the prompt survive
# since gcloud only splits on commas.
set +e
gcloud run jobs execute "$HARMONY_CLOUD_RUN_JOB" \
  --region="$HARMONY_CLOUD_RUN_REGION" \
  --async \
  --args="headless,/harmony-plugin:harmony-conduct $TICKET --one-shot"
EXECUTE_SUBMIT_EXIT=$?
set -e

# The exec-env-vars file held the minted token in cleartext on disk for exactly one call's worth of
# time. Delete it the moment BOTH calls above have returned — success or failure, it is never reused.
rm -f "$EXEC_ENV_FILE"

# B-717 plan-gate correction 1: resolve the execution via the existing conduction-id label lookup —
# POLL briefly until it appears (submission is async; the execution may not be listable the instant
# `execute` returns), taking the NEWEST (B-713 retries reuse the same label, so an older execution
# from a prior attempt must never be mistaken for this one). Do NOT parse `execute`'s own stdout for
# the execution name — this wrapper never keys on stdout (the agent-portability guardrail extends to
# this script too), and gcloud's stdout shape for `execute` is not a stable API surface.
resolve_execution_name() {
  local attempt
  for attempt in $(seq 1 15); do
    local name
    name="$(gcloud run jobs executions list \
      --job="$HARMONY_CLOUD_RUN_JOB" \
      --region="$HARMONY_CLOUD_RUN_REGION" \
      --filter="metadata.labels.conduction-id=$CONDUCTION_ID" \
      --sort-by="~metadata.creationTimestamp" \
      --format='value(metadata.name)' \
      --limit=1 || true)"
    if [ -n "$name" ]; then
      echo "$name"
      return 0
    fi
    sleep 1
  done
  return 1
}

EXECUTION_NAME="$(resolve_execution_name || true)"

# B-717 item 6: release the lock the MOMENT the execution exists (or resolution definitively failed)
# — env/labels are already snapshotted into the execution at creation, so nothing past this point
# needs the lock. The EXIT trap (release_lock) is the crash-safety backstop; this explicit call is
# what actually narrows the held duration to the few seconds above.
release_lock

if [ -z "$EXECUTION_NAME" ]; then
  echo "cloud-worker-launch: no execution found labelled conduction-id=$CONDUCTION_ID after submitting (execute's own submit exit was $EXECUTE_SUBMIT_EXIT, not trusted)" >&2
  exit 1
fi

# 4. Poll for a terminal state — this wrapper used to rely on `execute --wait` to block here; B-717
#    narrows the lock to the update+execute+resolve section above, so this wrapper now does its own
#    UNLOCKED poll loop instead (the conductor's own per-launch deadline — src/daemon/scheduler.ts —
#    bounds the OVERALL wait from the caller's side; this loop just watches for completion).
#
# SMOKE-TEST GAP (accepted design cf579f0f pt.1) — CONFIRMED via live observation (2026-08-03):
# parsing on status.succeededCount/failedCount/completionTime is CORRECT and matches the real
# `executions describe` output. Observed shapes, for reference (this wrapper still parses ONLY the
# count fields below, never the conditions array, for control flow):
#   succeeded: conditions[type=Completed].status=="True", succeededCount:1
#   failed:    conditions[type=Completed].status=="False", reason:"NonZeroExitCode", failedCount:1
# A reaped/cancelled execution is INDISTINGUISHABLE from a failed one by this exit code, and this must
# remain so: the conductor's own in-process `timedOut` flag (src/daemon/scheduler.ts) owns worker-timeout
# classification, per classify.ts's never-key-on-the-code rule — do not special-case cancellation here.
# All 4 ACs on B-754 stay unchecked regardless: they require a live Cloud Run job to check against,
# and code-only evidence satisfies none of them (human's explicit deferral, 2026-08-03).
POLL_S="${HARMONY_CLOUD_LAUNCH_POLL_S:-5}"
while :; do
  COMPLETION="$(gcloud run jobs executions describe "$EXECUTION_NAME" \
    --region="$HARMONY_CLOUD_RUN_REGION" \
    --format='value(status.completionTime)' 2>/dev/null || true)"
  [ -n "$COMPLETION" ] && break
  sleep "$POLL_S"
done

# B-754-element fix (2026-08-04, found while diagnosing B-726's live cloud verify failure):
# `--format='value(...)'` prints tab/space-separated columns, and when a column (e.g.
# succeededCount) is null/absent, gcloud emits nothing for it — the shell's `read` strips that
# leading empty field and every remaining field shifts left, so FAILED's value lands in the
# SUCCEEDED variable. Every FAILED execution (succeededCount null, failedCount=1) therefore parsed
# as SUCCEEDED=1 and the wrapper exited 0 on a failed build. Parse via `--format=json` + `jq` instead,
# defaulting each field with `// 0` / `// ""` so a null/absent field can never shift the others.
read -r SUCCEEDED FAILED COMPLETION < <(
  gcloud run jobs executions describe "$EXECUTION_NAME" \
    --region="$HARMONY_CLOUD_RUN_REGION" \
    --format=json \
  | jq -r '[.status.succeededCount // 0, .status.failedCount // 0, .status.completionTime // ""] | @tsv'
)
SUCCEEDED="${SUCCEEDED:-0}"
FAILED="${FAILED:-0}"

if [ "$SUCCEEDED" -ge 1 ] 2>/dev/null; then
  exit 0
elif [ "$FAILED" -ge 1 ] 2>/dev/null; then
  # B-1187: map a distinguishable kill reason to the conductor's kill-reason exit codes (72 = memory limit,
  # 73 = task timeout/deadline; both classify as a dirty exit, exactly like 1). The mapping reads
  # the conditions[] reason/message fields of the documented Execution resource and is NOT live-verified: no
  # specimen of a memory- or timeout-killed execution was available. Anything unrecognised keeps exit 1.
  KILL_HINT="$(gcloud run jobs executions describe "$EXECUTION_NAME" \
      --region="$HARMONY_CLOUD_RUN_REGION" --format=json 2>/dev/null \
    | jq -r '[(.status | (.conditions // []))[] | ((.reason // "") + " " + (.message // ""))] | join(" ") | ascii_downcase' 2>/dev/null || true)"
  case "$KILL_HINT" in
    *memory*) echo "cloud-worker-launch: execution $EXECUTION_NAME failed — killed: memory limit — dirty exit" >&2; exit 72 ;;
    *timeout*|*deadline*|*"timed out"*) echo "cloud-worker-launch: execution $EXECUTION_NAME failed — killed: task timeout — dirty exit" >&2; exit 73 ;;
  esac
  exit 1
else
  # Neither succeededCount nor failedCount set ⇒ still reconciling. Never hang, never guess
  # success: treat as dirty so the conductor's classifier parks/retries it, exactly like any other
  # dirty exit (src/daemon/classify.ts branch 6).
  echo "cloud-worker-launch: execution $EXECUTION_NAME has neither succeededCount nor failedCount set (completionTime='${COMPLETION:-}') — treating as dirty" >&2
  exit 1
fi
