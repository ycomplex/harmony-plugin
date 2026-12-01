# Sourced by launchers. Nonsecret metadata only; values never appear in argv/logs.
# B-1523: the allowlist of keys the leg is handed lives next to this file. Resolved from this file's own
# location (it is sourced, so BASH_SOURCE, never the cwd): the remote conductor runs it from its image, a local
# conductor from a checkout.
FIGMA_LAUNCH_METADATA_KEYS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/launch-metadata-keys.json"
figma_launch_context() {
  FIGMA_CONTEXT="$(node "$HARMONY_PLUGIN_DIR/dist/bin/harmony.js" figma context)" || { echo "Figma context unavailable; launching without Figma." >&2; FIGMA_CONTEXT='{"state":"disconnected","connections_enabled":false}'; }
  # Fail closed on absent/false enablement, even if stale metadata contains refs.
  FIGMA_CONTEXT="$(printf '%s' "$FIGMA_CONTEXT" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const m=JSON.parse(s);process.stdout.write(JSON.stringify(m.connections_enabled===true?(m.state==="connected"&&(!Number.isFinite(Date.parse(m.access_expires_at))||Date.parse(m.access_expires_at)<=Date.now())?{...m,state:"reconnect",access_version:undefined,pat_version:undefined}:m):{state:"disconnected",connections_enabled:false}))})')" || return 1
  # B-1523: only the allowlisted launch metadata reaches the leg. The library map and component map can be
  # hundreds of KB, which kubectl's env-file reader drops silently with every later line (GIT_TOKEN among them);
  # the leg reads the maps over RPC with its own token instead. Key order follows the context, so a workspace
  # with no Figma connection gets exactly the variable it always had.
  FIGMA_CONTEXT_B64="$(printf '%s' "$FIGMA_CONTEXT" | FIGMA_KEYS_FILE="$FIGMA_LAUNCH_METADATA_KEYS" node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const keys=JSON.parse(require("fs").readFileSync(process.env.FIGMA_KEYS_FILE,"utf8"));if(!Array.isArray(keys)||!keys.every(k=>typeof k==="string"))process.exit(1);const m=JSON.parse(s);const o={};for(const k of Object.keys(m))if(keys.includes(k))o[k]=m[k];process.stdout.write(Buffer.from(JSON.stringify(o)).toString("base64"))})')" || { echo "Figma launch metadata allowlist unreadable at $FIGMA_LAUNCH_METADATA_KEYS; refusing launch." >&2; return 1; }
  FIGMA_ACCESS_REF="$(printf '%s' "$FIGMA_CONTEXT" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const m=JSON.parse(s);if(m.state==="disconnected"||m.state==="reconnect")return;if(m.state!=="connected"||!Number.isFinite(Date.parse(m.access_expires_at))||Date.parse(m.access_expires_at)<=Date.now())process.exit(1);for(const k of ["access_version","pat_version"])if(!/^projects\/harmony-conductor\/secrets\/harmony-figma-ws-[a-f0-9-]{36}-(access|pat)\/versions\/\d+$/.test(m[k]||""))process.exit(1);process.stdout.write(m.access_version)})')" || { echo 'Figma needs reconnection; refusing launch.' >&2; return 1; }
  FIGMA_PAT_REF="$(printf '%s' "$FIGMA_CONTEXT" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).state==="connected"?JSON.parse(s).pat_version||"":""))')" || return 1
}
figma_read_tokens() {
  # $1 is a private temporary directory on the launcher host, never the worker.
  [ -n "$FIGMA_ACCESS_REF" ] || return 0
  ( umask 077
    gcloud secrets versions access "${FIGMA_ACCESS_REF##*/}" --secret="$(printf '%s' "$FIGMA_ACCESS_REF" | cut -d/ -f4)" --project=harmony-conductor --out-file="$1/access-token" &&
    gcloud secrets versions access "${FIGMA_PAT_REF##*/}" --secret="$(printf '%s' "$FIGMA_PAT_REF" | cut -d/ -f4)" --project=harmony-conductor --out-file="$1/pat"
  )
}
