#!/usr/bin/env bash
# B-694 provisioning — runs FROM the runtime-cloned plugin (never baked into
# the image), so this logic is always the cloned ref's own. It wires the run
# directory's Harmony env via the same settings-triple mechanism the B-488
# staging channel uses (scripts/setup-channel-env.sh), configures git + gh,
# shims the harmony CLI, and CONFIRMS the environment pairing via get_project
# BEFORE any work — then drops to a shell (dogfood) or runs the headless agent.
set -euo pipefail

# B-726 (a): PLUGIN_DIR + WORKDIR now live INSIDE the cloned harmony-workspace
# checkout (mirrors the interactive layout — see entrypoint.sh's clone order)
# so all three CLAUDE.md levels (workspace, plugin, web) load by ordinary file
# ancestry, exactly as an interactive session gets.
# B-1478: a leg that took the plugin from the released download runs from that release instead
# (container/entrypoint.sh exports HARMONY_PLUGIN_DIR=$HOME/harmony-plugin, read-only, and exec's ITS copy of
# this script). The entrypoint unsets HARMONY_PLUGIN_DIR on every clone leg, so a clone leg is unchanged.
PLUGIN_DIR="${HARMONY_PLUGIN_DIR:-/workspace/workspace/plugin}"
# B-1478: where the plugin came from — release | clone | clone-fallback(<reason>). Unset = no setting = clone.
PLUGIN_SOURCE_RESULT="${HARMONY_PLUGIN_SOURCE_RESULT:-clone}"
WORKDIR="${HARMONY_WORKDIR:-/workspace/workspace}"
mkdir -p "$WORKDIR"

# Local-only git-exclude for .claude/ in the workspace clone (B-726 (a)) — NOT
# the committed .gitignore, so an interactive founder checkout of the same
# repo doesn't silently ignore a real .claude/. Harmless here: this container
# clone is ephemeral/--rm (B-694).
if [ -d "$WORKDIR/.git" ] && ! grep -qxF '.claude/' "$WORKDIR/.git/info/exclude" 2>/dev/null; then
  mkdir -p "$WORKDIR/.git/info"
  echo '.claude/' >> "$WORKDIR/.git/info/exclude"
fi

# --- Resolve the READ PLANE: which Harmony/Supabase the MCP + CLI talk to. --
# This is NOT deploy targeting. Deploys happen in CI from GitHub secrets after
# a merge; HARMONY_TARGET=staging does NOT deploy anything to staging — this
# container only ever pushes a branch and opens a PR.
#
# The URL pair below mirrors the canonical environment map (workspace
# CLAUDE.md deploy table, B-707) and src/tools/environment.ts KNOWN_REFS —
# reviewed together in this repo. Drift cannot slip through: the get_project
# confirmation below resolves the target through the REAL KNOWN_REFS and
# aborts on mismatch.
HARMONY_TARGET="${HARMONY_TARGET:-prod}"

# B-800 AC2: a per-deployment config's launcher.supabase.url TAKES PRECEDENCE when present and
# non-empty. Read directly via `node .../dist/bin/harmony.js` (not the $HOME/bin/harmony shim,
# which is not wired yet at this point in the script, and not `harmony login`, which needs
# HARMONY_API_TOKEN which is not validated yet either). The hardcoded case statement below is the
# DOCUMENTED PER-DEPLOYMENT FACT fallback this AC accepts in place of a full migration — it MUST
# keep working byte-for-byte with no ~/.harmony/deployment.json present (true for the live dogfood
# conductor today), so this lookup is best-effort and never fails the script.
DEPLOYMENT_CONFIG_PATH="${HARMONY_DEPLOYMENT_CONFIG:-$HOME/.harmony/deployment.json}"
CONFIG_SUPABASE_URL=""
if [ -f "$DEPLOYMENT_CONFIG_PATH" ]; then
  CONFIG_SUPABASE_URL="$(node "$PLUGIN_DIR/dist/bin/harmony.js" config get launcher.supabase.url 2>/dev/null || true)"
fi

if [ -n "$CONFIG_SUPABASE_URL" ]; then
  SUPABASE_URL="$CONFIG_SUPABASE_URL"
else
  case "$HARMONY_TARGET" in
    prod)    SUPABASE_URL="https://eioxsunvhakmelhanmnn.supabase.co" ;;
    staging) SUPABASE_URL="https://meqkdgncdzromunylyxf.supabase.co" ;;
    custom)  SUPABASE_URL="${HARMONY_SUPABASE_URL:?HARMONY_TARGET=custom needs HARMONY_SUPABASE_URL — see plugin/container/env.example (copy it and fill it in — container/README.md Quick start)}" ;;
    *)
      echo "Unknown HARMONY_TARGET '$HARMONY_TARGET' (expected prod | staging | custom)" >&2
      exit 1
      ;;
  esac
fi

: "${HARMONY_API_TOKEN:?HARMONY_API_TOKEN is required (the board API token for the chosen target) — see plugin/container/env.example (copy it and fill it in — container/README.md Quick start)}"
# The plugin's shared core carries a baked prod anon-key default; staging and
# custom must supply theirs (Supabase dashboard > Project Settings > API keys).
# Refuse conflicting aliases before setup or any board exchange; never print values.
if [ -n "${HARMONY_SUPABASE_ANON_KEY:-}" ] && [ -n "${HARMONY_SUPABASE_PUBLISHABLE_KEY:-}" ] && [ "$HARMONY_SUPABASE_ANON_KEY" != "$HARMONY_SUPABASE_PUBLISHABLE_KEY" ]; then
  echo "Conflicting Supabase public key aliases: HARMONY_SUPABASE_ANON_KEY and HARMONY_SUPABASE_PUBLISHABLE_KEY" >&2
  exit 1
fi
if [ "$HARMONY_TARGET" != "prod" ] && [ -z "${HARMONY_SUPABASE_ANON_KEY:-${HARMONY_SUPABASE_PUBLISHABLE_KEY:-}}" ]; then
  echo "HARMONY_SUPABASE_ANON_KEY or HARMONY_SUPABASE_PUBLISHABLE_KEY is required for HARMONY_TARGET=$HARMONY_TARGET — see plugin/container/env.example (copy it and fill it in — container/README.md Quick start)" >&2
  exit 1
fi
ANON_KEY="${HARMONY_SUPABASE_ANON_KEY:-${HARMONY_SUPABASE_PUBLISHABLE_KEY:-}}"

# --- Wire the run directory via the shared channel mechanism (B-488). -------
if [ -n "$ANON_KEY" ]; then
  "$PLUGIN_DIR/scripts/setup-channel-env.sh" "$WORKDIR" "$SUPABASE_URL" "$ANON_KEY" "$HARMONY_API_TOKEN"
else
  # Prod with the baked default key: write the triple minus the anon key.
  "$PLUGIN_DIR/scripts/setup-channel-env.sh" "$WORKDIR" "$SUPABASE_URL" "" "$HARMONY_API_TOKEN"
fi
export HARMONY_SUPABASE_URL="$SUPABASE_URL"
[ -n "$ANON_KEY" ] && export HARMONY_SUPABASE_ANON_KEY="$ANON_KEY"
export HARMONY_API_TOKEN

# --- Git identity + gh auth (works for founder PAT now, bot creds later). ---
git config --global user.name  "${GIT_USER_NAME:-Harmony Worker}"
git config --global user.email "${GIT_USER_EMAIL:-worker@ycomplex.com}"
if command -v gh >/dev/null 2>&1; then
  printf '%s' "$GIT_TOKEN" | gh auth login --with-token >/dev/null 2>&1 || \
    echo "Warning: gh auth login failed; PR creation will not work until it succeeds." >&2
fi

# --- Shim the harmony CLI from the cloned plugin's committed dist. ----------
mkdir -p "$HOME/bin"
cat >"$HOME/bin/harmony" <<EOF
#!/bin/sh
exec node "$PLUGIN_DIR/dist/bin/harmony.js" "\$@"
EOF
chmod 755 "$HOME/bin/harmony"
export PATH="$HOME/bin:$PATH"

# --- Install the declared build agent (B-719). ------------------------------
# Config levers (CLI flag / settings.json) do NOT reach Task-tool subagents in
# headless -p; a DECLARED agent's frontmatter permissionMode is the one lever
# that does. Clone-sourced so it never drifts from the provisioned ref.
mkdir -p "$HOME/.claude/agents"
cp "$PLUGIN_DIR/container/agents/harmony-build.md" "$HOME/.claude/agents/harmony-build.md"

# --- Confirm the environment pairing (AC2) BEFORE any work. -----------------
# harmony login writes ~/.harmony/config.json (the CLI has no env-token
# fallback); get_project then resolves the target through the plugin's real
# KNOWN_REFS — the mechanical cross-check on the URL pair above.
harmony login --token "$HARMONY_API_TOKEN" >/dev/null
ENV_JSON="$(harmony --json project info)"
ACTUAL_TARGET="$(printf '%s' "$ENV_JSON" | jq -r '.environment.target // empty')"
PLUGIN_VERSION="$(printf '%s' "$ENV_JSON" | jq -r '.environment.plugin_version // empty')"
if [ "$ACTUAL_TARGET" != "$HARMONY_TARGET" ]; then
  echo "Environment mismatch: requested HARMONY_TARGET=$HARMONY_TARGET but get_project reports '$ACTUAL_TARGET'." >&2
  echo "Refusing to proceed — fix the config before running any build." >&2
  exit 1
fi

# --- Ref/target fidelity (B-726 (d), re-keyed onto ONE var by B-803) — the B-383 invariant:
# plugin `prod` must never run against a board a `main`-ref plugin may not be schema-compatible
# with. B-383 is enforced by the marketplace pinning source.ref: "prod"; this container clones the
# ref directly and never reads that pin, so it needs its own check. Computed here (banner echo,
# always shown); ENFORCED only in headless mode below — shell/dogfood stays exempt unconditionally.
#
# B-803: ONE posture var, HARMONY_PLUGIN_POSTURE, replaces the old PLUGIN_REF +
# HARMONY_ACK_PLUGIN_AHEAD_OF_PROD pair (which could be set inconsistently, and the ack half was
# unreachable on the cloud profile — Cloud Run's --env-vars-file REPLACES the job env, and
# write_exec_env_file never forwarded it). Parsed ONCE, here, into {ref, acked}:
#   prod        -> ref=prod  (the safe default posture)
#   ack:<ref>   -> ref=<ref>, acked (the ahead-of-prod risk is explicitly accepted)
#   <ref>       -> ref=<ref>, NOT acked (a bare ref with no "ack:" prefix)
#   unset       -> defaults to "prod", NOT acked
#
# B-1222: production is the default for new deployments. A staging project explicitly
# supplies ack:staging through the merged config, mint and both launchers (regression-tested).
# Both prod and staging carry generated dist/; main remains source-only.
PLUGIN_POSTURE="${HARMONY_PLUGIN_POSTURE:-prod}"
case "$PLUGIN_POSTURE" in
  ack:*)
    PLUGIN_REF="${PLUGIN_POSTURE#ack:}"
    AHEAD_OF_PROD_ACKED=1
    ;;
  *)
    PLUGIN_REF="$PLUGIN_POSTURE"
    AHEAD_OF_PROD_ACKED=0
    ;;
esac
AHEAD_OF_PROD_ACK=""
if [ "$ACTUAL_TARGET" = "prod" ] && [ "$PLUGIN_REF" != "prod" ] && [ "$AHEAD_OF_PROD_ACKED" = "1" ]; then
  AHEAD_OF_PROD_ACK=" (ACK'd ahead-of-prod override active)"
fi
echo "Environment confirmed: target=$ACTUAL_TARGET plugin_ref=$PLUGIN_REF plugin_version=$PLUGIN_VERSION plugin_source=$PLUGIN_SOURCE_RESULT workdir=$WORKDIR$AHEAD_OF_PROD_ACK"

# --- B-1074: surface which Claude Code version this worker's image carries. -
if [ -f /etc/harmony-claude-version ]; then
  echo "provision.sh: image Claude Code version: $(cat /etc/harmony-claude-version)"
else
  echo "provision.sh: image Claude Code version: unknown (pre-B-1074 image, no /etc/harmony-claude-version)"
fi

# --- B-1076: the Codex layer's version, when the image carries it (agent-codex). ----------
if [ -f /etc/harmony-codex-version ]; then
  echo "provision.sh: image Codex version: $(cat /etc/harmony-codex-version)"
fi

# --- B-929: per-repo toolchain activation (strictly conditional). ------------
# A build leg for a project that pins a Node version or package manager other
# than Harmony's own used to die on this image's single baked Node 22. The
# clones exist by now (container/entrypoint.sh cloned them, either from
# HARMONY_REPOS_JSON or the three-slot fallback), so this is the first point at
# which a repo's OWN declaration can be read.
#
# STRICTLY CONDITIONAL (B-929 AC2): container/activate-toolchain.sh touches
# nothing at all for a repo that declares no .nvmrc / .node-version /
# engines.node / packageManager — which is every one of Harmony's own three
# repos today, so this loop is a proven no-op for every existing deployment. It
# is deliberately NON-FATAL: a repo whose declared pin cannot be honoured logs a
# warning and the leg continues on the image default, because a toolchain
# convenience must never be able to kill a leg that would otherwise have run.
b929_repo_paths() {
  if [ -n "${HARMONY_REPOS_JSON:-}" ]; then
    # Same base64-JSON channel entrypoint.sh cloned from (B-814) — read the
    # paths back rather than re-deriving them, so the two can never disagree.
    printf '%s' "$HARMONY_REPOS_JSON" | base64 -d 2>/dev/null | jq -r '.[].path' 2>/dev/null || true
  else
    # The three-slot fallback shape entrypoint.sh clones when no repos[] is
    # configured (AC3 there), listed here in the same order.
    printf '%s\n' /workspace/workspace /workspace/workspace/web /workspace/workspace/plugin
  fi
}
while IFS= read -r B929_REPO_PATH; do
  [ -n "$B929_REPO_PATH" ] || continue
  [ -d "$B929_REPO_PATH" ] || continue
  "$PLUGIN_DIR/container/activate-toolchain.sh" "$B929_REPO_PATH" \
    || echo "provision.sh: WARNING — toolchain activation failed for $B929_REPO_PATH; continuing on the image default Node $(node --version)" >&2
done < <(b929_repo_paths)
# Adopt whatever was persisted into THIS process too, so the leg's own agent
# (exec'd below) inherits the activated toolchain. The file only exists when
# something was actually activated — this line is a no-op otherwise.
if [ -f "$HOME/.harmony-toolchain.sh" ]; then
  # shellcheck source=/dev/null
  . "$HOME/.harmony-toolchain.sh"
  echo "provision.sh: B-929 toolchain active — node $(node --version)"
fi

# --- B-1184: Playwright browser cache (strictly conditional, non-fatal). -----
# A repo that declares Playwright gets chromium installed into the Playwright cache once; on a GKE
# leg that cache is the ticket disk's subPath, so later legs on the ticket find it. See
# container/install-playwright.sh.
while IFS= read -r B1184_REPO_PATH; do
  [ -n "$B1184_REPO_PATH" ] || continue
  [ -d "$B1184_REPO_PATH" ] || continue
  "$PLUGIN_DIR/container/install-playwright.sh" "$B1184_REPO_PATH" \
    || echo "provision.sh: WARNING — Playwright browser install failed for $B1184_REPO_PATH; continuing" >&2
done < <(b929_repo_paths)

# --- B-708: the leg's own container runtime (strictly conditional). ----------
# An image built with the engine layer (container/docker-engine/Dockerfile)
# carries a start script the worker may run as root through one sudoers rule.
# Starting it here gives the leg a Docker engine of its OWN, inside this
# container: the project's Compose stack lives entirely in the leg, publishes on
# this container's own 127.0.0.1, and is gone when the container is removed.
#
# STRICTLY CONDITIONAL: on an image without the layer — every existing
# deployment — the script is absent and this block does nothing at all (no
# output, no file). It is deliberately NON-FATAL: the engine only starts in a
# container run --privileged (the Docker-host launch profile, container/README.md),
# and a leg on any other profile must still run, just without a runtime.
if [ -x /usr/local/bin/harmony-start-dockerd ]; then
  if sudo -n /usr/local/bin/harmony-start-dockerd; then
    echo "provision.sh: container runtime ready ($(docker --version))"
  else
    echo "provision.sh: WARNING — the container runtime is not available in this leg (the engine did not start; the worker is probably not privileged). Continuing without it." >&2
  fi
fi
# --- end B-708 container runtime ---------------------------------------------

# --- B-869: self-provisioning is a DELIBERATE contract, not a gap. ----------
# This image (see container/Dockerfile) bakes NO `node_modules/` for any cloned
# repo -- HARMONY_BUILD_CONTAINER=1 (the image-baked marker above) means "this
# leg's own agent is expected to run `npm ci` itself", inside the cloned repo,
# before it runs that repo's tests/build/lint. provision.sh deliberately stops
# at cloning + environment wiring + toolchain activation (B-929, above) and
# does NOT pre-install any repo's JS dependencies -- the agent's own build-gate
# steps (this project's start-work / harmony-build agent) own that. A container
# whose leg reports failures because dependencies were never installed is
# working as designed; the fix is the leg running `npm ci`, not baking
# `node_modules` into this image (B-869 AC2).
# --- Hand off. --------------------------------------------------------------
if [ $# -eq 0 ] && [ ! -t 0 ]; then
  # A mis-provisioned non-interactive invocation (e.g. a Cloud Run job execution with no
  # --args) must fail loud, not silently drop into the dogfood shell and exit 0 having done
  # no work — that exact silent-empty-run cost a park and a live diagnosis (B-754, 2026-08-03).
  echo "ERROR: no mode argument given and stdin is not a TTY — refusing to silently drop into the dogfood shell." >&2
  echo "Pass 'shell' explicitly for an interactive dogfood session, or 'headless <prompt>' for an agent run." >&2
  exit 1
fi
MODE="${1:-shell}"
case "$MODE" in
  shell)
    echo "Dogfood shell. For an agent session: cd $WORKDIR && claude --plugin-dir $PLUGIN_DIR"
    cd "$WORKDIR"
    # B-1451: the push guard covers a dogfood shell too.
    "$PLUGIN_DIR/container/git-guard/install.sh" "$HOME/.harmony/git-guard" "$HOME/bin" "$PLUGIN_DIR" >&2 ||
      echo "B-1451: push guard install failed; continuing without it." >&2
    exec bash
    ;;
  headless)
    shift || true
    PROMPT="${1:?headless mode needs a prompt argument}"

    # B-726 (d) / B-803: fail closed, headless-mode only, if this worker would run a plugin ref
    # ahead of the prod board it just confirmed against — unless the founder has explicitly ack'd
    # that posture via HARMONY_PLUGIN_POSTURE=ack:<ref>. HARMONY_PLUGIN_POSTURE must ride the BASE
    # container env (~/.harmony-container.env) so the mint script folds it into every per-leg env
    # file — on the cloud profile, per-leg --env-vars-file REPLACES the job's literal env, so a
    # flag wired anywhere else never reaches this check on cloud.
    if [ "$ACTUAL_TARGET" = "prod" ] && [ "$PLUGIN_REF" != "prod" ] && [ "$AHEAD_OF_PROD_ACKED" != "1" ]; then
      echo "Refusing to start: HARMONY_PLUGIN_POSTURE=$PLUGIN_POSTURE resolves to plugin_ref=$PLUGIN_REF, ahead of the prod board this worker just confirmed against (target=$ACTUAL_TARGET) — the B-383 invariant." >&2
      echo "Set HARMONY_PLUGIN_POSTURE=ack:$PLUGIN_REF in ~/.harmony-container.env to explicitly accept this dev-heavy posture (echoed in the banner above), or pin HARMONY_PLUGIN_POSTURE=prod." >&2
      exit 1
    fi

    # --- B-1478: a leg that fell back from the released download to the clone says so on its ticket. -----
    # ONE comment per leg, through the plugin's own CLI. Best-effort: a failed post only warns, never stops the
    # leg (the fallback itself is already on stderr as the entrypoint's PLUGIN-SOURCE-FALLBACK line). The ticket
    # is the launcher's TICKET, else the one the conduct prompt names; with neither, nothing is posted.
    if [[ "$PLUGIN_SOURCE_RESULT" == clone-fallback\(* ]]; then
      B1478_TICKET="${TICKET:-}"
      if [ -z "$B1478_TICKET" ] && [[ "$PROMPT" =~ harmony-conduct[[:space:]]+([A-Za-z][A-Za-z0-9]*-[0-9]+) ]]; then
        B1478_TICKET="${BASH_REMATCH[1]}"
      fi
      if [ -n "$B1478_TICKET" ]; then
        B1478_REASON="${PLUGIN_SOURCE_RESULT#clone-fallback(}"
        B1478_REASON="${B1478_REASON%)}"
        node "$PLUGIN_DIR/dist/bin/harmony.js" tasks comment "$B1478_TICKET" \
          "Plugin source: this leg was set to take the plugin from the released download (plugin_source \"release\") but cloned it instead (PLUGIN-SOURCE-FALLBACK): $B1478_REASON. This leg continues from the clone of $PLUGIN_REF." \
          >/dev/null 2>&1 || echo "B-1478: could not post the plugin-source fallback comment on $B1478_TICKET; continuing." >&2
      fi
    fi

    # B-1077: every leg launches THROUGH the agent-adapter registry (src/agents/registry.ts),
    # selected per run by run_config.agent.adapter (absent = claude-code). `harmony agent ...`
    # (src/cli/commands/agent.ts) is the only thing that knows the runtime's binary, argv and
    # credential rules — this script never names the runtime's command itself. Every `harmony
    # agent` subcommand exits non-zero with a "Refusing to start: ..." line on stderr for an
    # unknown or malformed adapter (no fallback to claude-code).
    AGENT_BINARY="$(node "$PLUGIN_DIR/dist/bin/harmony.js" agent binary)" || exit 1
    command -v "$AGENT_BINARY" >/dev/null 2>&1 || {
      echo "headless mode needs the agent image (this looks like the base target — no $AGENT_BINARY installed)." >&2
      exit 1
    }
    # Empty-value shadow guard (same class as the anon-key omit): --env-file
    # turns a blank line into a set-but-empty var, and an empty
    # ANTHROPIC_API_KEY would shadow the OAuth token.
    [ -z "${ANTHROPIC_API_KEY:-}" ] && unset ANTHROPIC_API_KEY
    [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && unset CLAUDE_CODE_OAUTH_TOKEN
    # B-1077 / B-934: the adapter's auth seam decides. Two credentials at once (e.g.
    # ANTHROPIC_API_KEY beside CLAUDE_CODE_OAUTH_TOKEN) is a config error and REFUSES the leg —
    # before B-1077 this only warned and let the API key win. No credential at all refuses too.
    if ! AGENT_CREDENTIAL="$(node "$PLUGIN_DIR/dist/bin/harmony.js" agent check-credentials)"; then
      echo "See plugin/container/env.example (copy it and fill it in — container/README.md Quick start)." >&2
      exit 1
    fi
    echo "B-1077: agent credential: $AGENT_CREDENTIAL." >&2
    # B-825: never let the headless runtime's 600s background-task ceiling kill a
    # still-running delegated build (B-688's build died exactly this way — twice).
    # Build subagents are foreground by rule (start-work O3); this export is the
    # safety net for anything that still slips into the background. The conductor's
    # 90-minute worker deadline (B-739) remains the outer bound on the leg.
    export CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0

    # --- B-1076: prepare a non-default (Codex) leg THROUGH the adapter. -------------------------
    # Claude needs nothing rendered (it loads the plugin by flag; its agent file was copied above).
    # For any other adapter `harmony agent render` writes the runtime's config, its ONE generated
    # AGENTS.md, the .agents/skills link and the copy-in of the mounted login-cache file — and exits
    # non-zero ("Refusing to start: …", which this script treats as fatal) when HARMONY_CODEX_AUTH_FILE
    # is unset or the file is missing. This script never opens, prints or copies that file itself,
    # and neither does anything it calls except the adapter's own byte copy.
    AGENT_ID="$(node "$PLUGIN_DIR/dist/bin/harmony.js" agent resolve)" || exit 1
    # B-1306: the enabled path never mounts or copies a full login. Initialize access before render.
    if [ "$AGENT_ID" = codex ] && [ "${HARMONY_CODEX_TOKEN_ONLY:-0}" = 1 ] && [ "${HARMONY_CODEX_PROVIDER:-openai}" = openai ]; then
      export CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
      . "$PLUGIN_DIR/container/codex-version.sh" || { echo 'codex-login-configuration-missing: supported CLI guard unavailable' >&2; exit 1; }
      codex_version_matches "$PLUGIN_DIR/container/codex-version" "$(codex --version)" || { echo 'codex-login-configuration-missing: token reload requires the committed supported CLI' >&2; exit 1; }
      node "$PLUGIN_DIR/dist/bin/codex-auth.js" worker --once || exit 1
      node "$PLUGIN_DIR/dist/bin/codex-auth.js" worker --watch &
      B1306_UPDATER_PID=$!
    fi
    if [ "$AGENT_ID" != "claude-code" ]; then
      RENDER_REPO_ARGS=()
      while IFS= read -r B1076_REPO_PATH; do
        # B-1478: a release leg never cloned the is_plugin entry's path; only repos on disk are rendered.
        [ -n "$B1076_REPO_PATH" ] && [ -d "$B1076_REPO_PATH" ] && RENDER_REPO_ARGS+=("$B1076_REPO_PATH")
      done < <(b929_repo_paths)
      if [ "${#RENDER_REPO_ARGS[@]}" -gt 0 ]; then
        node "$PLUGIN_DIR/dist/bin/harmony.js" agent render --plugin-dir "$PLUGIN_DIR" --workspace "$WORKDIR" \
          --extra-repo "${RENDER_REPO_ARGS[@]}" || exit 1
      else
        node "$PLUGIN_DIR/dist/bin/harmony.js" agent render --plugin-dir "$PLUGIN_DIR" --workspace "$WORKDIR" || exit 1
      fi
      # The image-baked CLAUDE_HEADLESS_FLAGS (and any cross-conduction `--resume <claude id>` an
      # upstream script injected into it) are CLAUDE flags: never offered to another runtime. The
      # per-run passthrough for a non-Claude leg is CODEX_HEADLESS_FLAGS (empty by default — the
      # adapter's argv carries the runtime's own permission envelope).
      CLAUDE_HEADLESS_FLAGS="${CODEX_HEADLESS_FLAGS:-}"
      # The skills address the plugin as ${CLAUDE_PLUGIN_ROOT}. Claude's harness sets it; a Codex leg
      # gets it here (the shell tool inherits this environment — verified, docs/codex-phase0-findings.md).
      export CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR"
      echo "B-1076: agent adapter: $AGENT_ID (config, AGENTS.md and skills rendered)." >&2
    fi
    cd "$WORKDIR"

    # --- B-1451: guard pushes, detach the plugin code checkout, refuse a dirty one. ----------------
    # The push-only git wrapper sends every `git push` through the pre-push guard (protected
    # branches, the plugin checkout's main worktree, credential shapes). docs/worker-git-guard.md.
    "$PLUGIN_DIR/container/git-guard/install.sh" "$HOME/.harmony/git-guard" "$HOME/bin" "$PLUGIN_DIR" >&2 ||
      echo "B-1451: push guard install failed; continuing without it." >&2
    # B-1478: only a plugin CHECKOUT is detached and dirty-checked: PLUGIN_DIR must be its own git repository's
    # top level. A release directory is not a repository, and these git commands run against it would reach
    # whatever repository encloses it. The default clone path is always the entrypoint's own clone, so it is
    # not re-checked (its commands are exactly what they were before B-1478).
    B1478_PLUGIN_IS_CHECKOUT=1
    if [ -n "${HARMONY_PLUGIN_DIR:-}" ]; then
      B1478_TOPLEVEL="$(git -C "$PLUGIN_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
      if [ -z "$B1478_TOPLEVEL" ] || [ "$B1478_TOPLEVEL" != "$(cd "$PLUGIN_DIR" && pwd -P)" ]; then
        B1478_PLUGIN_IS_CHECKOUT=0
      fi
    fi
    if [ "$B1478_PLUGIN_IS_CHECKOUT" = "1" ]; then
      git -C "$PLUGIN_DIR" checkout -q --detach 2>/dev/null || true
      for b1451_branch in staging prod main; do
        git -C "$PLUGIN_DIR" branch -q -D "$b1451_branch" >/dev/null 2>&1 || true
      done
      echo "B-1451: plugin checkout detached at $(git -C "$PLUGIN_DIR" rev-parse --short HEAD 2>/dev/null); local staging/prod/main deleted." >&2
      # Once, before the FIRST agent launch only (never on a relaunch, resume or handoff). Nothing
      # between here and the launch writes into the checkout (install-worker writes $HOME/.harmony).
      "$PLUGIN_DIR/container/git-guard/dirty-check.sh" "$PLUGIN_DIR" || exit 1
    else
      echo "B-1451: plugin dir $PLUGIN_DIR is not a git checkout (plugin_source=$PLUGIN_SOURCE_RESULT, read-only); nothing to detach or dirty-check." >&2
    fi

    # --- B-718: same-conduction resume discovery + best-effort --resume wiring (AC5). -----------
    # B-1201: a connected workspace must authenticate from mounted access token only.
    if [ -n "${HARMONY_FIGMA_CONTEXT_B64:-}" ]; then
      HARMONY_FIGMA_WORKER_CONTEXT_FILE="$(mktemp)"
      export HARMONY_FIGMA_WORKER_CONTEXT_FILE
      # B-1451: Figma is never fatal; the Claude config goes to $HOME/.harmony, never the checkout.
      B1451_FIGMA_MCP_CONFIG="$HOME/.harmony/figma-mcp.json"
      rm -f "$B1451_FIGMA_MCP_CONFIG"
      node "$PLUGIN_DIR/dist/bin/harmony.js" figma install-worker --adapter "$AGENT_ID" --plugin-dir "$PLUGIN_DIR" ||
        echo "B-1451: figma install-worker failed (exit $?); this leg runs without Figma." >&2
      if [ -s "$B1451_FIGMA_MCP_CONFIG" ]; then
        export HARMONY_FIGMA_MCP_CONFIG="$B1451_FIGMA_MCP_CONFIG"
      fi
      if [ -s "$HARMONY_FIGMA_WORKER_CONTEXT_FILE" ]; then
        HARMONY_FIGMA_CONTEXT_B64="$(cat "$HARMONY_FIGMA_WORKER_CONTEXT_FILE")"
        export HARMONY_FIGMA_CONTEXT_B64
        unset FIGMA_MCP_ACCESS_TOKEN
      elif [ -f /secrets/figma/access-token ]; then
        FIGMA_MCP_ACCESS_TOKEN="$(cat /secrets/figma/access-token)"
        export FIGMA_MCP_ACCESS_TOKEN
      fi
      rm -f "$HARMONY_FIGMA_WORKER_CONTEXT_FILE"
      unset HARMONY_FIGMA_WORKER_CONTEXT_FILE
    fi

    # Both launch profiles already mount/symlink the SAME {ticket}/{conduction_id}/projects
    # directory for every leg of ONE conduction (container/daemon-profile.example.json's `launch`
    # template; container/entrypoint.sh's cloud-profile symlink block), so a prior leg's session
    # file already physically sits at $HOME/.claude/projects before this leg's claude invocation
    # ever starts — nothing to mount, just discover the id already there. Cross-conduction (after a
    # park + re-conduct) is handled UPSTREAM of this script: container/entrypoint.sh (cloud profile)
    # and scripts/resume-discovery.mjs (local docker profile, host-side) may have already injected
    # `--resume <id>` into CLAUDE_HEADLESS_FLAGS by the time this script runs — this block only ever
    # ADDS a resume flag when $HOME/.claude/projects (the SAME-conduction tier) itself already has a
    # session, which by construction (see both upstream scripts' own "current conduction already has
    # a session" skip check) never collides with an upstream cross-conduction injection.
    #
    # Gated on run_config.session_resume.enabled (v1: a plain on/off boolean, no reshape-count
    # heuristic) — read from whichever B-846 delivery form this launch actually used. Best-effort
    # throughout: any failure below (a malformed run-config, an unreadable projects dir) degrades to
    # "no resume id found", never blocks the leg.
    RUN_CONFIG_JSON=""
    if [ -n "${HARMONY_RUN_CONFIG_PATH:-}" ] && [ -f "$HARMONY_RUN_CONFIG_PATH" ]; then
      RUN_CONFIG_JSON="$(cat "$HARMONY_RUN_CONFIG_PATH" 2>/dev/null || true)"
    elif [ -n "${HARMONY_RUN_CONFIG_JSON:-}" ]; then
      RUN_CONFIG_JSON="$(printf '%s' "$HARMONY_RUN_CONFIG_JSON" | base64 -d 2>/dev/null || true)"
    fi
    SESSION_RESUME_ENABLED="false"
    if [ -n "$RUN_CONFIG_JSON" ]; then
      # Capture jq's stdout/stderr (2>&1) and its real exit status without letting a jq parse
      # failure trip this script's `set -e` (a bare `VAR="$(cmd)"` assignment DOES trip set -e on
      # a nonzero exit — testing it via `&& ... || ...` is what keeps this best-effort). A parse
      # failure is logged loudly to stderr (matching this script's existing >&2 convention) instead
      # of being silently indistinguishable from a legitimate `enabled: false` — the value still
      # safely degrades to "false" either way; this only fixes the missing signal.
      JQ_RESULT="$(printf '%s' "$RUN_CONFIG_JSON" | jq -r '.session_resume.enabled // false' 2>&1)" && JQ_EXIT=0 || JQ_EXIT=$?
      if [ "$JQ_EXIT" -eq 0 ]; then
        SESSION_RESUME_ENABLED="$JQ_RESULT"
      else
        echo "provision.sh: WARNING — failed to parse run_config JSON for session_resume.enabled (jq: $JQ_RESULT); defaulting to disabled" >&2
      fi
    fi

    # B-1076: the Claude discovery below globs CLAUDE's transcript layout and only ever runs for a
    # claude-code leg (a Claude session id must never reach another runtime). B-1148: a Codex leg
    # has its OWN discovery (the thread file / rollout layout under $HOME/.codex/sessions, below);
    # any other runtime still never resumes.
    if [ "${AGENT_ID:-claude-code}" != "claude-code" ] && [ "${AGENT_ID:-claude-code}" != "codex" ]; then
      SESSION_RESUME_ENABLED="false"
    fi

    # --- B-1148: a Codex leg's model, resolved BEFORE the resume guard so the guard can weigh the
    # rollout against it. B-1076: another runtime cannot run a Claude alias. B-1147: the catalog is
    # runtime-scoped, so a Codex leg keeps HARMONY_MODEL ONLY when the catalog confirms it belongs to
    # this runtime (`harmony model normalize --offered-only --agent <id>`). A catalog outage
    # passes the launch value through unchanged; a reachable catalog rejects another runtime.
    # This also keeps an OLDER conductor's
    # Claude-catalog resolution (or a plugin build without --agent, which exits non-zero) from ever
    # reaching Codex. B-1148: otherwise the live catalog's PINNED Codex model for this deployment's
    # profile (`harmony model pinned-default --agent <id>`), then HARMONY_CODEX_MODEL (the
    # deployment's base env), else no -m at all (the runtime's own default). Claude's ordering is
    # unchanged: its CURRENT_MODEL is still taken from HARMONY_MODEL below the guard.
    CODEX_CURRENT_MODEL=""
    if [ "${AGENT_ID:-claude-code}" != "claude-code" ]; then
      if [ -n "${HARMONY_MODEL:-}" ]; then
        CODEX_CURRENT_MODEL="$(node "$PLUGIN_DIR/dist/bin/harmony.js" model normalize --offered-only --agent "${AGENT_ID}" "$HARMONY_MODEL" 2>/dev/null || printf '%s' "$HARMONY_MODEL")"
      fi
      if [ -z "$CODEX_CURRENT_MODEL" ]; then
        CODEX_CURRENT_MODEL="$(node "$PLUGIN_DIR/dist/bin/harmony.js" model pinned-default --agent "${AGENT_ID}" 2>/dev/null || true)"
        if [ -n "$CODEX_CURRENT_MODEL" ]; then
          echo "B-1148: no usable run/gate model for this ${AGENT_ID} leg — launching on the catalog's pinned model '$CODEX_CURRENT_MODEL'." >&2
        fi
      fi
    fi

    RESUME_SESSION_ID=""
    RESUME_SESSION_FILE=""
    # B-1148: the Codex sessions folder (the conduction's codex-sessions mount) and its thread file.
    CODEX_SESSIONS_DIR="$HOME/.codex/sessions"
    CODEX_THREAD_FILE="$CODEX_SESSIONS_DIR/.harmony-codex-thread.json"
    CODEX_CURRENT_THREAD=""
    if [ "$SESSION_RESUME_ENABLED" = "true" ] && [ "${AGENT_ID:-claude-code}" = "codex" ]; then
      # B-1148: Codex discovery. 1) the thread file the previous leg wrote (it names its agent —
      # `agent read-thread` accepts only agent "codex"); 2) HARMONY_CODEX_RESUME_THREAD (a re-conducted
      # ticket's sibling thread, injected by resume-discovery.mjs / entrypoint.sh — never through
      # CLAUDE_HEADLESS_FLAGS); 3) the newest rollout file (version-pinned layout,
      # docs/codex-phase0-findings.md "Resume"). Best-effort: nothing found ⇒ cold start.
      RESUME_SESSION_ID="$(node "$PLUGIN_DIR/dist/bin/harmony.js" agent read-thread "$CODEX_THREAD_FILE" 2>/dev/null || true)"
      if [ -z "$RESUME_SESSION_ID" ] && [ -n "${HARMONY_CODEX_RESUME_THREAD:-}" ]; then
        case "$HARMONY_CODEX_RESUME_THREAD" in
          *[!A-Za-z0-9_-]* | -*) echo "B-1148: ignoring malformed HARMONY_CODEX_RESUME_THREAD." >&2 ;;
          *) RESUME_SESSION_ID="$HARMONY_CODEX_RESUME_THREAD" ;;
        esac
      fi
      NEWEST_MTIME=0
      for f in "$CODEX_SESSIONS_DIR"/*/*/*/rollout-*.jsonl; do
        [ -f "$f" ] || continue
        if [ -n "$RESUME_SESSION_ID" ]; then
          case "$f" in
            *"-$RESUME_SESSION_ID.jsonl") RESUME_SESSION_FILE="$f"; break ;;
          esac
          continue
        fi
        mtime="$(stat -c '%Y' "$f" 2>/dev/null || echo 0)"
        if [ "$mtime" -gt "$NEWEST_MTIME" ]; then
          NEWEST_MTIME="$mtime"
          RESUME_SESSION_FILE="$f"
        fi
      done
      if [ -z "$RESUME_SESSION_ID" ] && [ -n "$RESUME_SESSION_FILE" ]; then
        # rollout-<YYYY-MM-DDTHH-MM-SS>-<thread-id>.jsonl: strip the prefix and the 19-char timestamp.
        B1148_BASE="$(basename "$RESUME_SESSION_FILE" .jsonl)"
        B1148_BASE="${B1148_BASE#rollout-}"
        RESUME_SESSION_ID="${B1148_BASE:20}"
        case "$RESUME_SESSION_ID" in
          '' | *[!A-Za-z0-9_-]* | -*) RESUME_SESSION_ID=""; RESUME_SESSION_FILE="" ;;
        esac
      fi
    fi
    if [ "$SESSION_RESUME_ENABLED" = "true" ] && [ "${AGENT_ID:-claude-code}" = "claude-code" ]; then
      NEWEST_MTIME=0
      for f in "$HOME/.claude/projects"/*/*.jsonl; do
        [ -f "$f" ] || continue
        mtime="$(stat -c '%Y' "$f" 2>/dev/null || echo 0)"
        if [ "$mtime" -gt "$NEWEST_MTIME" ]; then
          NEWEST_MTIME="$mtime"
          RESUME_SESSION_ID="$(basename "$f" .jsonl)"
          RESUME_SESSION_FILE="$f"
        fi
      done
    fi

    # --- B-895: unify the guard for an EXTERNALLY-injected --resume with the same-conduction one. -
    # entrypoint.sh's cross-conduction resume discovery (cloud profile) and
    # scripts/resume-discovery.mjs's cross-conduction discovery (local-docker profile, delivered via
    # the per-leg run.env's CLAUDE_HEADLESS_FLAGS line) both inject a bare `--resume <id>` into
    # CLAUDE_HEADLESS_FLAGS themselves, upstream of this script — same channel, either source (see
    # the B-718 block header comment above). Before this fix that injected flag rode straight through
    # into EXTRA_HEADLESS_FLAGS untouched and reached the iteration-1 COLD-start dispatch below with
    # NO guard at all: a failed attach there killed the whole leg instead of degrading to a genuine
    # cold start. This extracts any such id, STRIPS the `--resume <id>` pair out of the flags (so a
    # cold-start invocation never receives it unguarded), and — only when the same-conduction
    # discovery above found nothing (RESUME_SESSION_ID is still empty here) — feeds it into that SAME
    # variable, so it rides the SAME context-budget guard and the SAME captured-exit-code /
    # cold-start-fallback / log line below. When BOTH a same-conduction session and an
    # externally-injected id are present, the same-conduction one wins (more local/reliable) —
    # mirroring entrypoint.sh's own "skip cross-conduction injection when the CURRENT conduction
    # already has a session" rule, so in practice the two should never actually collide; this is a
    # tie-break for defense in depth, not an expected case. Best-effort throughout, matching every
    # other guard in this file: a malformed CLAUDE_HEADLESS_FLAGS degrades to "nothing extracted".
    EXTERNAL_RESUME_ID=""
    if [ -n "${CLAUDE_HEADLESS_FLAGS:-}" ]; then
      # shellcheck disable=SC2206
      B895_FLAGS=(${CLAUDE_HEADLESS_FLAGS})
      B895_REMAINING=()
      B895_I=0
      B895_N=${#B895_FLAGS[@]}
      while [ "$B895_I" -lt "$B895_N" ]; do
        B895_TOK="${B895_FLAGS[$B895_I]}"
        if [ "$B895_TOK" = "--resume" ] && [ "$((B895_I + 1))" -lt "$B895_N" ]; then
          EXTERNAL_RESUME_ID="${B895_FLAGS[$((B895_I + 1))]}"
          B895_I=$((B895_I + 2))
          continue
        fi
        B895_REMAINING+=("$B895_TOK")
        B895_I=$((B895_I + 1))
      done
      # shellcheck disable=SC2124
      CLAUDE_HEADLESS_FLAGS="${B895_REMAINING[*]+"${B895_REMAINING[*]}"}"
    fi

    # B-1148: only a Claude leg adopts an id from the flags — a Codex leg's cross-conduction thread
    # arrives as HARMONY_CODEX_RESUME_THREAD, never as a flag (stripped above either way).
    if [ -z "$RESUME_SESSION_ID" ] && [ -n "$EXTERNAL_RESUME_ID" ] && [ "${AGENT_ID:-claude-code}" = "claude-code" ]; then
      RESUME_SESSION_ID="$EXTERNAL_RESUME_ID"
      # Locate the on-disk session file for this id so the B-772 context-budget guard right below
      # can weigh it exactly like a same-conduction discovery — Fix 2 (entrypoint.sh) copies the
      # sibling session file into THIS conduction's own projects/<slug> tree before ever injecting
      # the flag, so this should always resolve for the cloud cross-conduction path; kept a
      # best-effort glob (matching the same-conduction discovery above) so a still-missing file just
      # degrades the context-budget guard to "allow the resume attempt" rather than blocking the leg.
      for f in "$HOME/.claude/projects"/*/"$RESUME_SESSION_ID.jsonl"; do
        [ -f "$f" ] || continue
        RESUME_SESSION_FILE="$f"
        break
      done
    fi

    # --- B-772: session-resume guard, narrowed to same-model context growth. --------------------
    # NOT the general model-switch case (a switch always cold-starts by construction — see the
    # bounded loop below); this is specifically "same model, but the resumable session has grown too
    # large for THAT model's context window". Best-effort throughout, matching every other guard in
    # this file: a lookup failure (no node/dist present, a malformed alias) degrades to "allow the
    # resume attempt" — the existing AC5 --resume-is-best-effort fallback already covers a resume
    # that turns out to be unusable for any OTHER reason. Only runs when there IS a resumable session
    # AND a model was actually resolved for this leg (HARMONY_MODEL set) — no model info, nothing to
    # compare a budget against.
    if [ "${AGENT_ID:-claude-code}" != "codex" ] && [ -n "$RESUME_SESSION_ID" ] && [ -n "${HARMONY_MODEL:-}" ] && [ -f "$RESUME_SESSION_FILE" ]; then
      SESSION_SIZE_BYTES="$(stat -c '%s' "$RESUME_SESSION_FILE" 2>/dev/null || echo 0)"
      CONTEXT_BUDGET_BYTES="$(node "$PLUGIN_DIR/dist/bin/harmony.js" model context-budget "$HARMONY_MODEL" 2>/dev/null || true)"
      if [ -n "$CONTEXT_BUDGET_BYTES" ] && [ "$SESSION_SIZE_BYTES" -gt "$CONTEXT_BUDGET_BYTES" ] 2>/dev/null; then
        echo "B-772: resumable session $RESUME_SESSION_ID is ${SESSION_SIZE_BYTES} bytes, over model '$HARMONY_MODEL''s ${CONTEXT_BUDGET_BYTES}-byte resume budget — cold-starting instead of resuming (session-resume guard)." >&2
        RESUME_SESSION_ID=""
        RESUME_SESSION_FILE=""
      fi
    fi
    # B-1527: the token ceiling, after the byte guard (Claude legs only). Measures the prior session's
    # context in tokens; only a literal `skip ` verdict starts fresh — any other answer resumes as before.
    B1527_SKIP=""
    if [ "${AGENT_ID:-claude-code}" = "claude-code" ] && [ -n "$RESUME_SESSION_ID" ] && [ -f "$RESUME_SESSION_FILE" ]; then
      B1527_PATH="same-conduction"
      if [ -n "$EXTERNAL_RESUME_ID" ] && [ "$RESUME_SESSION_ID" = "$EXTERNAL_RESUME_ID" ]; then
        B1527_PATH="cross-conduction"
      fi
      B1527_OUT="$(node "$PLUGIN_DIR/dist/bin/harmony.js" session resume-guard "$RESUME_SESSION_FILE" --path "$B1527_PATH")" || true
      if [[ "$B1527_OUT" == "skip "* ]]; then
        echo "B-1527: resumable session $RESUME_SESSION_ID is over the resume context ceiling ($B1527_OUT) — starting fresh instead of resuming." >&2
        B1527_SKIP="${B1527_OUT#skip } $B1527_PATH"
        RESUME_SESSION_ID=""
        RESUME_SESSION_FILE=""
      fi
    fi
    # B-1527: ONE ticket comment when a resume was skipped — this block's skip, else the entrypoint's
    # (HARMONY_RESUME_SKIPPED); never both. Best effort: a failed post never stops the leg.
    B1527_NOTE="${B1527_SKIP:-${HARMONY_RESUME_SKIPPED:-}}"
    if [ -n "$B1527_NOTE" ]; then
      B1527_TICKET="${TICKET:-}"
      if [ -z "$B1527_TICKET" ] && [[ "$PROMPT" =~ harmony-conduct[[:space:]]+([A-Za-z][A-Za-z0-9]*-[0-9]+) ]]; then
        B1527_TICKET="${BASH_REMATCH[1]}"
      fi
      read -r B1527_TOKENS B1527_CEILING B1527_SOURCE B1527_NOTE_PATH <<<"$B1527_NOTE" || true
      if [ -n "$B1527_TICKET" ]; then
        node "$PLUGIN_DIR/dist/bin/harmony.js" session skip-note --ticket "$B1527_TICKET" --tokens "${B1527_TOKENS:-0}" \
          --ceiling "${B1527_CEILING:-0}" --source "${B1527_SOURCE:-default}" --path "${B1527_NOTE_PATH:-same-conduction}" || true
      else
        echo "B-1527: session resume skipped but no ticket is known for this leg — no ticket comment posted." >&2
      fi
    fi
    # B-1148: the same guard for a Codex leg — the rollout file's size against the Codex catalog
    # row's budget for the model this leg will run on (`context-budget --agent codex`).
    if [ "${AGENT_ID:-claude-code}" = "codex" ] && [ -n "$RESUME_SESSION_ID" ] && [ -n "$CODEX_CURRENT_MODEL" ] && [ -f "$RESUME_SESSION_FILE" ]; then
      SESSION_SIZE_BYTES="$(stat -c '%s' "$RESUME_SESSION_FILE" 2>/dev/null || echo 0)"
      CONTEXT_BUDGET_BYTES="$(node "$PLUGIN_DIR/dist/bin/harmony.js" model context-budget --agent codex "$CODEX_CURRENT_MODEL" 2>/dev/null || true)"
      if [ -n "$CONTEXT_BUDGET_BYTES" ] && [ "$SESSION_SIZE_BYTES" -gt "$CONTEXT_BUDGET_BYTES" ] 2>/dev/null; then
        echo "B-772: resumable session $RESUME_SESSION_ID is ${SESSION_SIZE_BYTES} bytes, over model '$CODEX_CURRENT_MODEL''s ${CONTEXT_BUDGET_BYTES}-byte resume budget — cold-starting instead of resuming (session-resume guard)." >&2
        RESUME_SESSION_ID=""
        RESUME_SESSION_FILE=""
      fi
    fi

    # The upstream flags are deliberately word-split. EXTRA_HEADLESS_FLAGS_BASE never carries
    # --model — the switch loop below hands the CURRENT_MODEL to the adapter fresh every iteration,
    # so a switch never accumulates a second/stale --model flag.
    # shellcheck disable=SC2206
    EXTRA_HEADLESS_FLAGS_BASE=(${CLAUDE_HEADLESS_FLAGS:-})

    # --- B-916: per-invocation cost capture — the structured result format. -----------------------
    # The adapter's headless seam (B-1077) adds the runtime's structured-output flag (for Claude
    # Code, the JSON output format) to EVERY invocation it builds, unless the upstream flags already
    # chose a format — their choice wins, and the capture degrades to "no measurements recorded".
    # Each invocation then emits ONE JSON line at the END of its stdout, carrying THAT invocation's
    # usage / total_cost_usd / num_turns / duration, so every invocation of the leg is measured
    # identically — the B-718 resume attempt, its cold fallback, and every B-772 model-switch
    # iteration. This script no longer adds that flag itself (it would then appear twice).
    #
    # It is why the loop below captures each invocation's stdout to a file and RE-ECHOES its
    # `.result` verbatim afterwards: the entire stdout becomes that one JSON line, so launching
    # WITHOUT the re-echo would silently replace B-720's readable operator tail (the last few tool
    # calls, the "I'm parking because..." line) with a machine blob.

    # --- B-1077: build ONE invocation's launch command through the adapter. ---------------------
    # Fills AGENT_ARGV with the full command (binary first) for the given resume id ($1, may be
    # empty) and the CURRENT_MODEL, from `harmony agent argv`'s NUL-separated output — the only
    # encoding that survives a prompt with spaces, quotes or newlines. A refusal (unknown/malformed
    # adapter) or an empty answer ends the leg: there is no hand-assembled fallback command.
    # --- B-1178: the Codex offer's model provider, resolved once per model. -------------------------
    # `harmony agent provider` reads the live catalog row of CURRENT_MODEL (an inactive row still answers —
    # the run named it). openai, a model the catalog does not know, or no reachable catalog: nothing changes
    # (no table, no flag — the launch is exactly what it was before B-1178), unless the launcher named a
    # provider for this leg (HARMONY_CODEX_PROVIDER), which then stands. Any other provider: `agent
    # render-provider` re-renders config.toml with its [model_providers.<name>] table and context window —
    # refusing unless that provider's key is mounted and the login cache is not — and `agent argv` gets
    # `--provider`, which puts `-c model_provider=<name>` on exec AND on exec resume (the B-1148 in-place
    # switch). A provider this build does not know, or one that differs from the launcher's, ends the leg.
    B1178_PROVIDER_FOR_MODEL="__unresolved__"
    CODEX_PROVIDER_ARGS=()
    _b1178_codex_provider() {
      [ "${AGENT_ID:-claude-code}" = "codex" ] || return 0
      [ "$CURRENT_MODEL" != "$B1178_PROVIDER_FOR_MODEL" ] || return 0
      B1178_PROVIDER_FOR_MODEL="$CURRENT_MODEL"
      CODEX_PROVIDER_ARGS=()
      local facts="" err_file rc=0 provider="" window="" window_args=()
      if [ -n "$CURRENT_MODEL" ]; then
        err_file="$(mktemp)"
        facts="$(node "$PLUGIN_DIR/dist/bin/harmony.js" agent provider --agent codex --model "$CURRENT_MODEL" --json 2>"$err_file")" || rc=$?
        if [ "$rc" -eq 2 ]; then
          cat "$err_file" >&2
          rm -f "$err_file"
          echo "B-1178: model '$CURRENT_MODEL' names a provider this plugin does not know — no worker launched." >&2
          exit 1
        fi
        rm -f "$err_file"
        if [ "$rc" -eq 0 ] && [ -n "$facts" ]; then
          provider="$(printf '%s' "$facts" | jq -r '.provider // ""' 2>/dev/null || true)"
          window="$(printf '%s' "$facts" | jq -r '.context_window_tokens // ""' 2>/dev/null || true)"
        fi
      fi
      [ -n "$provider" ] || provider="${HARMONY_CODEX_PROVIDER:-openai}"
      if [ -n "${HARMONY_CODEX_PROVIDER:-}" ] && [ "$provider" != "$HARMONY_CODEX_PROVIDER" ]; then
        echo "B-1178: Refusing to start: this leg was launched for provider '$HARMONY_CODEX_PROVIDER' but model '$CURRENT_MODEL' is served by '$provider' — no worker launched." >&2
        exit 1
      fi
      [ "$provider" != "openai" ] || return 0
      if [ -n "$window" ]; then window_args=(--context-window "$window"); fi
      node "$PLUGIN_DIR/dist/bin/harmony.js" agent render-provider --plugin-dir "$PLUGIN_DIR" --provider "$provider" ${window_args[@]+"${window_args[@]}"} || {
        echo "B-1178: \`harmony agent render-provider\` refused (see stderr above) — no worker launched." >&2
        exit 1
      }
      CODEX_PROVIDER_ARGS=(--provider "$provider")
      echo "B-1178: model '$CURRENT_MODEL' runs on provider '$provider' (its API key; no login cache)." >&2
    }

    AGENT_ARGV=()
    _agent_argv() {
      local resume_args=() model_args=() argv_file tok
      if [ -n "${1:-}" ]; then
        resume_args=(--resume "$1")
      fi
      if [ -n "$CURRENT_MODEL" ]; then
        model_args=(--model "$CURRENT_MODEL")
      fi
      if [ "${AGENT_ID:-claude-code}" = "codex" ]; then _b1178_codex_provider; fi
      AGENT_ARGV=()
      argv_file="$(mktemp)"
      if ! node "$PLUGIN_DIR/dist/bin/harmony.js" agent argv \
        --plugin-dir "$PLUGIN_DIR" --prompt "${INVOCATION_PROMPT:-$PROMPT}" ${resume_args[@]+"${resume_args[@]}"} ${model_args[@]+"${model_args[@]}"} ${CODEX_PROVIDER_ARGS[@]+"${CODEX_PROVIDER_ARGS[@]}"} \
        -- ${EXTRA_HEADLESS_FLAGS_BASE[@]+"${EXTRA_HEADLESS_FLAGS_BASE[@]}"} >"$argv_file"; then
        rm -f "$argv_file"
        echo "B-1077: \`harmony agent argv\` refused or failed (see stderr above) — no worker launched." >&2
        exit 1
      fi
      while IFS= read -r -d '' tok; do
        AGENT_ARGV+=("$tok")
      done <"$argv_file"
      rm -f "$argv_file"
      if [ "${#AGENT_ARGV[@]}" -eq 0 ]; then
        echo "B-1077: \`harmony agent argv\` printed no launch command — no worker launched." >&2
        exit 1
      fi
    }

    # B-1534: which prompt this invocation sends. A launch that RESUMES a session already holding a
    # current, uncompacted copy of the harmony-conduct skill for the same arguments sends a short
    # continuation prompt (src/tools/session-injection.ts); every other launch sends $PROMPT unchanged.
    # Any doubt or failure means the full prompt. INVOCATION_PROMPT is read only by _agent_argv.
    # $1 = resume | cross-resume | cold | cold-fallback, $2 = the resumed session file (resume only).
    INVOCATION_PROMPT=""; B1534_KIND=full; B1534_REASON=""; B1534_OFFSET=0
    _b1534_choose() {
      local invocation="$1" session_file="${2:-}" out="" kind="" reason="" chosen="" session_label="new"
      INVOCATION_PROMPT="$PROMPT"; B1534_KIND=full; B1534_REASON=chooser-failed
      if [ -n "$session_file" ]; then session_label="$(basename "$session_file" .jsonl)"; fi
      if [ "${AGENT_ID:-claude-code}" != "claude-code" ]; then
        B1534_REASON=codex-out-of-scope
      else
        out="$(node "$PLUGIN_DIR/dist/bin/harmony.js" session prompt-choice --prompt "$PROMPT" --plugin-dir "$PLUGIN_DIR" \
          --invocation "$invocation" ${session_file:+--session-file "$session_file"} 2>/dev/null)" || true
        kind="$(printf '%s' "$out" | jq -r '.prompt_kind // empty' 2>/dev/null)" || kind=""
        reason="$(printf '%s' "$out" | jq -r '.reason // empty' 2>/dev/null)" || reason=""
        chosen="$(printf '%s' "$out" | jq -r '.prompt // empty' 2>/dev/null)" || chosen=""
        if { [ "$kind" = full ] || [ "$kind" = continuation ]; } && [ -n "$reason" ] && [ -n "$chosen" ]; then
          B1534_KIND="$kind"; B1534_REASON="$reason"
          if [ "$kind" = continuation ]; then INVOCATION_PROMPT="$chosen"; fi
        fi
      fi
      echo "B-1534: prompt=$B1534_KIND reason=$B1534_REASON invocation=$invocation session=$session_label" >&2
    }
    # B-1534: after a FULL-prompt invocation, record the injection beside its transcript so the next
    # resume can send the continuation. Called just before _b916_record_invocation, which deletes the
    # capture file. $1 = the stdout capture, $2 = the transcript offset before the
    # invocation (resume) or 0, $3 = the resumed session file (resume only). Never fails the leg.
    _b1534_record() {
      [ "$B1534_KIND" = full ] || return 0
      [ "$B1534_REASON" != codex-out-of-scope ] || return 0
      local sid="" f="" offset="${2:-0}"
      sid="$(jq -rR 'fromjson? | .session_id? // empty' <"$1" 2>/dev/null | tail -n 1)" || sid=""
      case "$sid" in '' | *[!A-Za-z0-9_-]*) sid="" ;; esac
      if [ -n "$sid" ]; then
        for f in "$HOME"/.claude/projects/*/"$sid".jsonl; do
          [ -f "$f" ] && break
          f=""
        done
      fi
      if [ -z "$sid" ] || [ -z "$f" ]; then
        echo "B-1534: no session id in this invocation's output; no injection marker written." >&2
        return 0
      fi
      if [ "$f" != "${3:-}" ]; then offset=0; fi
      node "$PLUGIN_DIR/dist/bin/harmony.js" session record-injection --prompt "$PROMPT" --plugin-dir "$PLUGIN_DIR" \
        --session-file "$f" --offset "$offset" || true
    }

    # B-772: HARMONY_MODEL is the conductor's already-resolved per-gate/per-run/pinned-default model
    # choice (src/config/run-config.ts's getModelForGate, delivered via the minted run.env file —
    # see scripts/mint-installation-token.mjs's composeModelLine). Guarded exactly like the
    # --resume wiring above: when unset/empty (an older conductor build, or a deployment profile that
    # doesn't render {model}), CURRENT_MODEL stays empty and every invocation below runs
    # byte-for-byte unchanged — no --model flag at all, never an empty one.
    CURRENT_MODEL="${HARMONY_MODEL:-}"
    # B-1076 / B-1147 / B-1148: a non-Claude leg runs on the model resolved ABOVE the resume guard
    # (catalog-confirmed HARMONY_MODEL, else the catalog's pinned model), else HARMONY_CODEX_MODEL
    # (the deployment's base env), else no -m at all (the runtime's own default).
    if [ "${AGENT_ID:-claude-code}" != "claude-code" ]; then
      if [ -n "$CODEX_CURRENT_MODEL" ]; then
        CURRENT_MODEL="$CODEX_CURRENT_MODEL"
      else
        CURRENT_MODEL="${HARMONY_CODEX_MODEL:-}"
      fi
    fi

    # B-1148: after every Codex invocation, record its thread id ({agent:"codex", thread_id, model,
    # time}) in the conduction's sessions folder, so the next leg (and an in-place model switch) can
    # resume it. Best-effort: a capture with no thread.started leaves the previous file untouched.
    # $1 = the invocation's stdout capture. Claude legs: a no-op.
    _b1148_record_thread() {
      [ "${AGENT_ID:-claude-code}" = "codex" ] || return 0
      local id
      id="$(node "$PLUGIN_DIR/dist/bin/harmony.js" agent write-thread --dir "$CODEX_SESSIONS_DIR" \
        --stdout-file "$1" --model "$CURRENT_MODEL" 2>/dev/null || true)"
      if [ -n "$id" ]; then
        CODEX_CURRENT_THREAD="$id"
      fi
    }

    # B-1353: snapshot the selected Codex rollout BEFORE each invocation. Request rows appended
    # after this byte offset belong to this invocation, regardless of terminal cumulative totals.
    B1353_REQUEST_FILE=""
    B1353_REQUEST_OFFSET=0
    B1353_PENDING_DIR="$CODEX_SESSIONS_DIR/.harmony-pending-costs"
    B1353_PENDING_FILE=""
    _b1353_save_pending() {
      [ "${AGENT_ID:-claude-code}" = "codex" ] || return 0
      [ -n "${HARMONY_CONDUCTION_ID:-}" ] || return 0
      mkdir -p "$B1353_PENDING_DIR" 2>/dev/null || return 0
      B1353_PENDING_FILE="$B1353_PENDING_DIR/${LEG_KEY}-${INVOCATION_INDEX}.json"
      local tmp="${B1353_PENDING_FILE}.tmp"
      jq -n --arg conduction_id "$HARMONY_CONDUCTION_ID" --arg leg_key "$LEG_KEY" \
        --arg gate "$LEG_GATE" --arg model "$CURRENT_MODEL" --arg id "${LEG_KEY}:${INVOCATION_INDEX}" \
        --arg usage_file "$B1353_REQUEST_FILE" --argjson offset "$B1353_REQUEST_OFFSET" \
        --argjson index "$INVOCATION_INDEX" '{conduction_id:$conduction_id,leg_key:$leg_key,gate:$gate,model:$model,id:$id,usage_file:$usage_file,offset:$offset,index:$index}' \
        > "$tmp" 2>/dev/null && chmod 600 "$tmp" && mv -f "$tmp" "$B1353_PENDING_FILE" || rm -f "$tmp"
    }
    _b1353_recover_pending() {
      [ "${AGENT_ID:-claude-code}" = "codex" ] || return 0
      [ -d "$B1353_PENDING_DIR" ] || return 0
      local pending capture ack cid lkey gate model usage_file offset idx id
      for pending in "$B1353_PENDING_DIR"/*.json; do
        [ -f "$pending" ] || continue
        usage_file="$(jq -r '.usage_file // empty' "$pending" 2>/dev/null || true)"
        # A cold invocation killed before it returned may not have exposed its new thread id yet.
        # Keep that manifest until the request boundary can be identified; never guess from a
        # cumulative terminal summary or charge it to the next invocation.
        [ -n "$usage_file" ] && [ -f "$usage_file" ] || continue
        cid="$(jq -r '.conduction_id' "$pending")"; lkey="$(jq -r '.leg_key' "$pending")"
        gate="$(jq -r '.gate' "$pending")"; model="$(jq -r '.model' "$pending")"
        offset="$(jq -r '.offset' "$pending")"; idx="$(jq -r '.index' "$pending")"; id="$(jq -r '.id' "$pending")"
        capture="$(mktemp)"; ack="$(mktemp)"
        node "$PLUGIN_DIR/dist/bin/harmony.js" leg-cost record --file "$capture" --gate "$gate" \
          --leg-key "$lkey" --invocation-index "$idx" --invocation-id "$id" --conduction-id "$cid" \
          --model "$model" --request-usage-file "$usage_file" --request-usage-offset "$offset" \
          --is-error --ack-file "$ack" >/dev/null 2>&1 || true
        if [ "$(cat "$ack" 2>/dev/null || true)" = "recorded" ]; then rm -f "$pending"; fi
        rm -f "$capture" "$ack"
      done
    }
    _b1353_begin_request_slice() {
      [ "${AGENT_ID:-claude-code}" = "codex" ] || return 0
      local thread_id="${1:-}" f
      [ -n "$thread_id" ] || { _b1353_save_pending; return 0; }
      for f in "$CODEX_SESSIONS_DIR"/*/*/*/rollout-*-${thread_id}.jsonl; do
        [ -f "$f" ] || continue
        B1353_REQUEST_FILE="$f"
        B1353_REQUEST_OFFSET="$(stat -c '%s' "$f" 2>/dev/null || echo unknown)"
        [[ "$B1353_REQUEST_OFFSET" =~ ^[0-9]+$ ]] || B1353_REQUEST_OFFSET=-1
        _b1353_save_pending
        return 0
      done
      _b1353_save_pending
    }

    # --- B-772 round 2: bounded in-worker model-switch loop --------------------------------------
    # The WORKER (skills/harmony-conduct/SKILL.md step 1d), not this conductor-fired guess, is what
    # actually enforces which model a gate runs on: at step 1 of every gate the running session
    # compares the gate it is about to work against $HARMONY_MODEL (re-exported below on every
    # iteration so it always reflects THIS turn's real launch model) and, on a mismatch, writes a
    # handoff request via `harmony model request-switch <alias>` and ends its turn without doing the
    # gate's work. This loop picks that request up and cold-starts a fresh `claude -p --model
    # <alias>` invocation in the SAME container — bounded at 7 iterations
    # (src/daemon/gate-phase.ts's GATES length: at most one switch per gate in one leg). A tripped
    # bound is logged, never silently swallowed; either way this script still exits with the LAST
    # completed invocation's own exit code, so the conductor's exit classifier is unaffected.
    #
    # Signal forwarding across the exec -> plain-call conversion. Every `claude` invocation below now
    # runs as a plain (non-exec'd) call — `exec` would replace this shell's OWN process image with
    # `claude`'s, which is exactly what let a SIGTERM/SIGINT reach `claude` directly before this
    # ticket; this script now needs to run code AFTER `claude` returns (the handoff check), so it can
    # no longer exec. A plain call makes THIS shell the direct signal recipient instead, and bash's
    # documented default is to defer running a trap handler until the current foreground command
    # returns — which would delay an operator reap or the conductor's deadline-kill by up to `claude`'s
    # own remaining runtime. Backgrounding each invocation (`"$@" &`) and `wait`-ing on its specific
    # PID avoids that: bash runs a pending trap as soon as it fires even while blocked in `wait PID`
    # (unlike a foreground non-`wait` command), so the trap below forwards the signal to `claude`
    # immediately, and `wait` then returns claude's own real exit status once it acts on the
    # forwarded signal — the same promptness the previous `exec`-based script gave the conductor's reap
    # path, preserved end-to-end. (Item 18 of this ticket's work list — a LIVE operator-reap smoke
    # test confirming this against the real conductor — is out of scope for this build; this reasoning
    # is the documented substitute pending that manual verification on staging.)
    MODEL_SWITCH_CHILD_PID=""
    # B-1167: a stop (TERM/INT) must end the leg, not look like an agent failure. `claude -p` exits 143 on
    # SIGTERM, which the B-718 resume branch would read as "failed to attach" and answer with a COLD agent
    # started during shutdown. The handler records the signal in this flag (primary signal; set even when
    # no child is alive, so a signal between invocations counts); an agent exit of 129/130/143 is the
    # backstop. Once set, no further agent invocation is started.
    B1167_STOP_SIGNAL=""
    _b1167_stop_requested() {
      [ -n "$B1167_STOP_SIGNAL" ] && return 0
      case "$1" in 129 | 130 | 143) return 0 ;; esac
      return 1
    }
    # Prints the status a stopped leg ends with: the agent's own 129/130/143, else the signal's 143/130,
    # else (agent already finished cleanly) 0.
    _b1167_stop_exit_code() {
      case "$1" in 129 | 130 | 143) echo "$1"; return 0 ;; esac
      case "$B1167_STOP_SIGNAL" in
        TERM) echo 143 ;;
        INT) echo 130 ;;
        *) echo 0 ;;
      esac
    }
    _b772_forward_signal() {
      B1167_STOP_SIGNAL="$1"
      if [ -n "$MODEL_SWITCH_CHILD_PID" ] && kill -0 "$MODEL_SWITCH_CHILD_PID" 2>/dev/null; then
        kill -s "$1" "$MODEL_SWITCH_CHILD_PID" 2>/dev/null || true
      fi
    }
    trap '[ -z "${B1306_UPDATER_PID:-}" ] || kill "$B1306_UPDATER_PID" 2>/dev/null || true' EXIT
    trap '_b772_forward_signal TERM' TERM
    trap '_b772_forward_signal INT' INT
    # B-1149: the wall-clock duration of each invocation, measured HERE around the agent process and
    # handed to `leg-cost record --duration-ms`. Claude's envelope carries its own duration_ms (which
    # still wins); Codex's stream carries none, so this is its duration.
    B1149_LAST_DURATION_MS=""
    _b1149_now_ms() {
      date +%s%3N 2>/dev/null || echo ""
    }
    _b772_run() {
      local started_ms ended_ms
      started_ms="$(_b1149_now_ms)"
      "$@" &
      MODEL_SWITCH_CHILD_PID=$!
      wait "$MODEL_SWITCH_CHILD_PID"
      local status=$?
      MODEL_SWITCH_CHILD_PID=""
      ended_ms="$(_b1149_now_ms)"
      B1149_LAST_DURATION_MS=""
      if [[ "$started_ms" =~ ^[0-9]+$ ]] && [[ "$ended_ms" =~ ^[0-9]+$ ]]; then
        B1149_LAST_DURATION_MS=$((ended_ms - started_ms))
      fi
      return $status
    }

    # --- B-916: one leg_key per LEG, minted HERE. -----------------------------------------------
    # The worker is the only thing that knows where one leg's invocations begin and end, so it — not
    # the DB, not the conductor — mints the key that groups them back together. Generated ONCE, before
    # the first invocation, and reused by every invocation of this leg. Nothing downstream parses
    # it; it is an opaque grouping key.
    LEG_KEY="$(date -u +%Y%m%dT%H%M%SZ)-$$-${RANDOM}"
    INVOCATION_INDEX=0
    LEG_GATE=""

    # Re-echo one captured invocation's `.result` to stdout, VERBATIM.
    #
    # WHY THIS STILL EXISTS, now that B-720's tail no longer comes from stdout (it is recorded from
    # the capture files below, by `_b720_record_output`): because THIS SCRIPT'S STDOUT IS STILL READ.
    # `--output-format json` turns a whole invocation into one machine line; without the re-echo,
    # everything attached to this container's stdout — Cloud Logging on the cloud profile, the
    # conductor's `[worker]` log lines on the docker profile, and anyone running the container by hand
    # — would see a JSON blob where the agent's prose used to be. Keeping stdout FAITHFUL is the
    # reason; feeding B-720's capture is no longer it. A capture that is NOT a result envelope (an
    # older CLI that ignored the flag, a wrapper/stub, a crash before the line was emitted, or
    # simply no jq on this image) is passed through byte-for-byte instead, so nothing a claude
    # invocation wrote to stdout can ever be swallowed by this feature.
    _b916_echo_result() {
      [ -s "$1" ] || return 0
      if [ "${AGENT_ID:-claude-code}" = codex ] && [ "${HARMONY_CODEX_TOKEN_ONLY:-0}" = 1 ] && [ "${HARMONY_CODEX_PROVIDER:-openai}" = openai ]; then
        node "$PLUGIN_DIR/dist/bin/codex-auth.js" check-output "$1" || exit 1
      fi
      if jq -e 'type == "object" and has("result")' "$1" >/dev/null 2>&1; then
        jq -r '.result // ""' "$1"
      else
        cat "$1"
      fi
    }

    # Stamp the gate for the invocation ABOUT TO RUN. Deliberately resolved BEFORE the invocation,
    # never at write time: by the time an invocation returns, the gate whose work it just did has
    # already advanced, so a write-time read would attribute this invocation's spend to the NEXT
    # activity. Best-effort — an empty result (no login, an unreadable row, a terminal state) is a
    # legitimate answer and the row is still written, with a null gate.
    _b916_stamp_gate() {
      if [ -z "${HARMONY_CONDUCTION_ID:-}" ]; then
        LEG_GATE=""
        return 0
      fi
      LEG_GATE="$(node "$PLUGIN_DIR/dist/bin/harmony.js" leg-cost resolve-gate 2>/dev/null || true)"
    }

    # Hand one captured invocation to the cost recorder, then drop the capture. Best-effort in the
    # strongest sense: the accessor already exits 0 on every failure it can have (see
    # src/cli/commands/leg-cost.ts), and this call is additionally `|| true`-guarded so not even a
    # missing node/dist can trip `set -e`. Skipped entirely outside a conducted run (no
    # HARMONY_CONDUCTION_ID — a manual/dogfood container), where there is no conduction for the row
    # to belong to and therefore nothing to record. $1 = the capture file. $3 (B-1528) = the ISO-8601
    # UTC start of an invocation launched with --resume: passed as `--resumed --started-at`, so the
    # recorder reads the context the resumed session entered with. Empty for every other invocation.
    _b916_record_invocation() {
      if [ -n "${HARMONY_CONDUCTION_ID:-}" ]; then
        local model_args=() duration_args=() usage_args=() error_args=() context_args=() invocation_id="${LEG_KEY}:${INVOCATION_INDEX}" f invocation_exit="${2:-0}" ack_file
        ack_file="$(mktemp)"
        if [ -n "$CURRENT_MODEL" ]; then
          model_args=(--model "$CURRENT_MODEL")
        fi
        if [ -n "${B1149_LAST_DURATION_MS:-}" ]; then
          duration_args=(--duration-ms "$B1149_LAST_DURATION_MS")
        fi
        if [ "${AGENT_ID:-claude-code}" = "codex" ]; then
          if [ -n "$B1353_REQUEST_FILE" ]; then
            usage_args=(--request-usage-file "$B1353_REQUEST_FILE" --request-usage-offset "$B1353_REQUEST_OFFSET")
          elif [ -n "$CODEX_CURRENT_THREAD" ]; then
            for f in "$CODEX_SESSIONS_DIR"/*/*/*/rollout-*-${CODEX_CURRENT_THREAD}.jsonl; do
              [ -f "$f" ] || continue
              B1353_REQUEST_FILE="$f"; B1353_REQUEST_OFFSET=0
              usage_args=(--request-usage-file "$f" --request-usage-offset 0)
              break
            done
          fi
          [ "$invocation_exit" -eq 0 ] || error_args=(--is-error)
          _b1353_save_pending
        fi
        if [ -n "${3:-}" ]; then
          context_args=(--resumed --started-at "$3")
        fi
        node "$PLUGIN_DIR/dist/bin/harmony.js" leg-cost record \
          --file "$1" --gate "$LEG_GATE" --leg-key "$LEG_KEY" \
          --invocation-index "$INVOCATION_INDEX" --invocation-id "$invocation_id" \
          ${model_args[@]+"${model_args[@]}"} ${duration_args[@]+"${duration_args[@]}"} ${usage_args[@]+"${usage_args[@]}"} ${error_args[@]+"${error_args[@]}"} ${context_args[@]+"${context_args[@]}"} --ack-file "$ack_file" >/dev/null 2>&1 || true
        if [ "$(cat "$ack_file" 2>/dev/null || true)" = "recorded" ]; then rm -f "$B1353_PENDING_FILE"; fi
        rm -f "$ack_file"
      fi
      INVOCATION_INDEX=$((INVOCATION_INDEX + 1))
      rm -f "$1"
    }

    # B-720 (replacement capture): record what THIS invocation actually wrote, as the WORKER's own
    # output row (`source=worker`).
    #
    # Why here and not in the conductor: the conductor captures the LAUNCH COMMAND's stdout, which is the
    # worker's only on the docker profile. On the cloud profile — the one production runs — the
    # launch command is a Cloud Run control-plane client and this container's stdout goes to Cloud
    # Logging, never through the conductor, so what the conductor captured there was launcher chatter
    # wearing the name "worker output". Captured HERE it is the worker's output on every profile.
    #
    # Reuses the SAME LEG_KEY as `_b916_record_invocation`, so a leg's output rows and its cost rows
    # join. The accessor itself bounds the tail at 64 KB and records the TOTAL byte count alongside
    # it, so the board's "showing the last N of M bytes" signal survives.
    #
    # Best-effort in the strongest sense, exactly like the cost recorder: the accessor already exits
    # 0 on every failure it can have and writes diagnostics to stderr ONLY (a stray stdout line
    # would corrupt the very capture it describes), and this call is additionally `|| true`-guarded
    # so not even a missing node/dist can trip `set -e`. Skipped entirely outside a conducted run
    # (no HARMONY_CONDUCTION_ID — a manual/dogfood container), where there is no conduction for the
    # row to belong to. $1 = the stdout capture file; $2 = the stderr capture file, when the branch
    # kept one (only the B-718 resume attempt does).
    _b720_record_output() {
      if [ -n "${HARMONY_CONDUCTION_ID:-}" ]; then
        local stderr_args=()
        if [ -n "${2:-}" ] && [ -f "${2:-}" ]; then
          stderr_args=(--stderr-file "$2")
        fi
        node "$PLUGIN_DIR/dist/bin/harmony.js" leg-output record \
          --file "$1" --source worker --agent "${AGENT_ID:-claude-code}" --leg-key "$LEG_KEY" --gate "$LEG_GATE" \
          ${stderr_args[@]+"${stderr_args[@]}"} >/dev/null 2>&1 || true
      fi
    }

    MAX_MODEL_SWITCH_ITERATIONS=7
    ITERATION=1
    LEG_EXIT=0
    # B-1050: this process can persist a requested alias on the ticket and the daemon
    # relaunches the next leg. Interactive workers omit this explicit capability.
    export HARMONY_MODEL_HANDOFF_CONSUMER=1

    # Retry cost rows whose invocation already ended but whose recorder could not reach the board.
    # The pending manifest keeps the original leg/model/gate and request byte boundary on the
    # session volume, so a later leg cannot absorb that usage into its own row.
    _b1353_recover_pending

    while :; do
      # B-1167: a stop that arrived before this iteration (before the first invocation, or between
      # model-switch iterations) starts nothing.
      if [ -n "$B1167_STOP_SIGNAL" ]; then
        LEG_EXIT="$(_b1167_stop_exit_code 0)"
        echo "B-1167: stop received — starting no further agent invocation (exit $LEG_EXIT)." >&2
        break
      fi
      if [ "$ITERATION" -gt "$MAX_MODEL_SWITCH_ITERATIONS" ]; then
        echo "B-772: model-switch loop hit its ${MAX_MODEL_SWITCH_ITERATIONS}-iteration bound — running no further re-invocations this leg (last completed turn's exit code stands)." >&2
        break
      fi

      # Re-export on every iteration so a running session's own `harmony model running-model` /
      # `echo "$HARMONY_MODEL"` always reflects the model THIS turn actually launched with,
      # including after a switch — never the conductor's original fire-time guess once a switch has
      # moved past it.
      export HARMONY_MODEL="$CURRENT_MODEL"

      # B-916: stamp the gate ONCE per iteration, before this iteration's invocation(s). One stamp
      # covers both halves of the resume/cold-fallback pair below because nothing can advance the
      # gate between them (the resume attempt failed to ATTACH — it never ran a turn).
      _b916_stamp_gate

      # B-1148: a Codex model switch (iteration 2+) resumes the current thread with the new -m, so the
      # resume branch below also runs then — RESUME_SESSION_ID is set only by the switch handoff.
      if [ -n "$RESUME_SESSION_ID" ] && { [ "$ITERATION" -eq 1 ] || [ "${AGENT_ID:-claude-code}" = "codex" ]; }; then
        # B-718 AC5: --resume is BEST-EFFORT. A resumed invocation that fails to even ATTACH
        # (corrupt/truncated session file, a session id the CLI rejects, a stale id left over from
        # an old conduction, the CLI binary itself being unavailable, a permission error reading the
        # session file, ...) must fall back to a COLD start — never fail the leg — and log that the
        # fallback happened, so the degradation is visible to an operator rather than silently
        # absorbed. The gate is a bare nonzero exit code, deliberately NOT keyed to any specific
        # stderr signature: discovery here is deterministic, so a session that fails with an error
        # string this gate doesn't recognize would otherwise re-fail identically on every
        # re-conduct, bricking the ticket with a park reason that never mentions sessions. Both
        # stderr AND (as of B-916) stdout are captured to files here; each is emitted verbatim right
        # after the attempt concludes either way, so nothing is lost — only its live interleaving
        # during the (expected-brief) resume-attach window. Dumping stderr verbatim is what keeps an
        # unfamiliar failure visible even though the fallback no longer requires recognizing it.
        echo "B-718: attempting to resume prior session $RESUME_SESSION_ID (run_config.session_resume.enabled=true)." >&2
        # B-1534: the resumed transcript's size before launch, and the prompt this resume sends.
        B1534_OFFSET="$(stat -c %s "$RESUME_SESSION_FILE" 2>/dev/null || echo 0)"
        case "$B1534_OFFSET" in '' | *[!0-9]*) B1534_OFFSET=0 ;; esac
        if [ -n "$EXTERNAL_RESUME_ID" ] && [ "$RESUME_SESSION_ID" = "$EXTERNAL_RESUME_ID" ]; then
          _b1534_choose cross-resume "$RESUME_SESSION_FILE"
        else
          _b1534_choose resume "$RESUME_SESSION_FILE"
        fi
        _agent_argv "$RESUME_SESSION_ID"
        RESUME_STDERR_FILE="$(mktemp)"
        RESUME_STDOUT_FILE="$(mktemp)"
        _b1353_begin_request_slice "$RESUME_SESSION_ID"
        # B-1528: the resumed invocation's start, so its recorder can read the context it entered with.
        B1528_RESUME_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ 2>/dev/null || true)"
        set +e
        _b772_run "${AGENT_ARGV[@]}" >"$RESUME_STDOUT_FILE" 2>"$RESUME_STDERR_FILE"
        RESUME_EXIT=$?
        set -e
        cat "$RESUME_STDERR_FILE" >&2
        # B-916: the resume ATTEMPT is an invocation like any other — re-echoed and recorded even
        # when it failed to attach (a failed attach still burns wall-clock, and a leg whose cost
        # excludes it under-reports what the run actually took).
        _b916_echo_result "$RESUME_STDOUT_FILE"
        # B-720: this is the ONE branch that captured stderr to its own file, so it is the one
        # branch whose recorded output can carry both halves. The stderr file's `rm` moved BELOW
        # this call for exactly that reason — an attach failure's stderr is the most useful text
        # this leg will produce, and dropping it before the record would have thrown it away.
        _b720_record_output "$RESUME_STDOUT_FILE" "$RESUME_STDERR_FILE"
        rm -f "$RESUME_STDERR_FILE"
        _b1148_record_thread "$RESUME_STDOUT_FILE"
        _b1534_record "$RESUME_STDOUT_FILE" "$B1534_OFFSET" "$RESUME_SESSION_FILE" || true
        _b916_record_invocation "$RESUME_STDOUT_FILE" "$RESUME_EXIT" "$B1528_RESUME_STARTED_AT"
        # B-1167: a stopped resume attempt is not a failed attach — no cold fallback, no further iteration.
        if _b1167_stop_requested "$RESUME_EXIT"; then
          LEG_EXIT="$(_b1167_stop_exit_code "$RESUME_EXIT")"
          echo "B-1167: stop received — starting no further agent invocation (exit $LEG_EXIT)." >&2
          break
        fi
        if [ "$RESUME_EXIT" -ne 0 ] && [ "$ITERATION" -gt 1 ]; then
          echo "B-1148: model switch to '$CURRENT_MODEL' — started a new thread (resuming thread $RESUME_SESSION_ID on the new model failed, exit $RESUME_EXIT)." >&2
        elif [ "$ITERATION" -gt 1 ]; then
          echo "B-1148: model switch to '$CURRENT_MODEL' — switched in place (resumed thread $RESUME_SESSION_ID)." >&2
        fi
        if [ "$RESUME_EXIT" -ne 0 ]; then
          echo "B-718: --resume $RESUME_SESSION_ID failed to attach (exit $RESUME_EXIT; see stderr above) — falling back to a COLD start. Resume was attempted and degraded gracefully; this is expected to be rare — investigate the persisted transcript mount if it recurs." >&2
          _b1534_choose cold-fallback
          _agent_argv ""
          FALLBACK_STDOUT_FILE="$(mktemp)"
          B1353_REQUEST_FILE=""; B1353_REQUEST_OFFSET=0; INVOCATION_EXIT=0
          _b1353_begin_request_slice ""
          set +e
          _b772_run "${AGENT_ARGV[@]}" >"$FALLBACK_STDOUT_FILE"
          INVOCATION_EXIT=$?
          set -e
          _b916_echo_result "$FALLBACK_STDOUT_FILE"
          _b720_record_output "$FALLBACK_STDOUT_FILE"
          _b1148_record_thread "$FALLBACK_STDOUT_FILE"
          _b1534_record "$FALLBACK_STDOUT_FILE" 0 || true
          _b916_record_invocation "$FALLBACK_STDOUT_FILE" "$INVOCATION_EXIT"
          LEG_EXIT=$INVOCATION_EXIT
          # B-916: before this ticket a nonzero exit here ended the script on the spot, via `set -e`.
          # That is preserved EXACTLY — as an explicit exit taken only AFTER the capture above has
          # been re-echoed and recorded, so the failing invocation (the one an operator most wants
          # the duration and cost of) is no longer the single invocation that goes unrecorded.
          # It exits $INVOCATION_EXIT, NOT $LEG_EXIT, on purpose: two contract tests extract this
          # whole block by slicing to the FIRST occurrence of the branch's final exit-LEG_EXIT line
          # (src/daemon/profile-contract.test.ts and src/tools/leg-cost-capture-contract.test.ts),
          # so that exact text must occur EXACTLY ONCE in this file — as the block's last line. A
          # colocated test in the latter file pins that uniqueness.
          [ "$INVOCATION_EXIT" -eq 0 ] || exit "$INVOCATION_EXIT"
        else
          LEG_EXIT=$RESUME_EXIT
        fi
      else
        # No prior session to resume (disabled, first leg ever, nothing resumable, or the
        # session-resume guard above just cleared it) on iteration 1 — the existing cold-start path,
        # unchanged from before B-772 when CURRENT_MODEL is also empty, other than B-916's stdout
        # capture + verbatim re-echo (which is byte-for-byte transparent to stdout by design).
        # CLAUDE_HEADLESS_FLAGS may still carry a CROSS-conduction --resume an upstream script
        # injected — passed through untouched here, exactly as it always has been. Every iteration
        # PAST the first is ALWAYS a cold start regardless — a model switch is itself a session
        # boundary (this ticket's accepted design), so there is never a `--resume` on iteration 2+.
        _b1534_choose cold
        _agent_argv ""
        COLD_STDOUT_FILE="$(mktemp)"
        B1353_REQUEST_FILE=""; B1353_REQUEST_OFFSET=0; INVOCATION_EXIT=0
        _b1353_begin_request_slice ""
        set +e
        _b772_run "${AGENT_ARGV[@]}" >"$COLD_STDOUT_FILE"
        INVOCATION_EXIT=$?
        set -e
        _b916_echo_result "$COLD_STDOUT_FILE"
        _b720_record_output "$COLD_STDOUT_FILE"
        _b1148_record_thread "$COLD_STDOUT_FILE"
        _b1534_record "$COLD_STDOUT_FILE" 0 || true
        _b916_record_invocation "$COLD_STDOUT_FILE" "$INVOCATION_EXIT"
        LEG_EXIT=$INVOCATION_EXIT
        # B-916: same preserved-`set -e` exit as the resume-fallback branch above — see its comment
        # (including why it names $INVOCATION_EXIT rather than $LEG_EXIT).
        [ "$INVOCATION_EXIT" -eq 0 ] || exit "$INVOCATION_EXIT"
      fi

      # B-1167: a stop during a cold invocation that exited 0 (nonzero exits left above) ends the leg here.
      if [ -n "$B1167_STOP_SIGNAL" ]; then
        echo "B-1167: stop received — starting no further agent invocation (exit $LEG_EXIT)." >&2
        break
      fi

      # --- did that turn ask to switch models? -----------------------------------------------
      REQUESTED_MODEL="$(node "$PLUGIN_DIR/dist/bin/harmony.js" model read-handoff 2>/dev/null || true)"
      if [ -z "$REQUESTED_MODEL" ]; then
        break
      fi
      # B-1148: a Codex leg validates against the Codex catalog rows; Claude's call is unchanged.
      if [ "${AGENT_ID:-claude-code}" = "codex" ]; then
        B1148_CHECK_AGENT=(--agent codex)
      else
        B1148_CHECK_AGENT=()
      fi
      if ! node "$PLUGIN_DIR/dist/bin/harmony.js" model check-alias ${B1148_CHECK_AGENT[@]+"${B1148_CHECK_AGENT[@]}"} "$REQUESTED_MODEL" >/dev/null 2>&1; then
        echo "B-772: handoff requested model '$REQUESTED_MODEL', which is NOT in the canonical allowlist — rejecting and NOT looping further (last completed turn's exit code stands)." >&2
        node "$PLUGIN_DIR/dist/bin/harmony.js" model clear-handoff >/dev/null 2>&1 || true
        break
      fi
      node "$PLUGIN_DIR/dist/bin/harmony.js" model clear-handoff >/dev/null 2>&1 || true
      if [ -n "$B1167_STOP_SIGNAL" ]; then
        LEG_EXIT="$(_b1167_stop_exit_code "$LEG_EXIT")"
        echo "B-1167: stop received — starting no further agent invocation (exit $LEG_EXIT)." >&2
        break
      fi
      if [ "${HARMONY_MODEL_HANDOFF_CONSUMER:-}" = "1" ]; then
        echo "B-1050: model handoff to '$REQUESTED_MODEL' was recorded; ending this leg for daemon relaunch." >&2
        break
      fi
      echo "B-772: model-switch handoff — re-invoking claude with --model $REQUESTED_MODEL (iteration $((ITERATION + 1)) of $MAX_MODEL_SWITCH_ITERATIONS)." >&2
      CURRENT_MODEL="$REQUESTED_MODEL"
      ITERATION=$((ITERATION + 1))
      # B-1148: a Codex switch resumes the current thread on the new model (in place); with no thread
      # to resume it starts a new one. Claude: every switch iteration stays a cold start.
      RESUME_SESSION_ID=""
      if [ "${AGENT_ID:-claude-code}" = "codex" ]; then
        if [ -n "$CODEX_CURRENT_THREAD" ]; then
          RESUME_SESSION_ID="$CODEX_CURRENT_THREAD"
        else
          echo "B-1148: model switch to '$CURRENT_MODEL' — started a new thread (no current thread id to resume)." >&2
        fi
      fi
    done

    exit "$LEG_EXIT"
    ;;
  *)
    echo "Unknown mode '$MODE' (expected: shell | headless <prompt>)" >&2
    exit 1
    ;;
esac
