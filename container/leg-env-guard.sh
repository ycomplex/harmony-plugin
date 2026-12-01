#!/usr/bin/env bash
# B-1523: refuse a leg environment the consumer would deliver only in part.
#
# Sourced by the three launchers (gke, cloud, docker-host), each resolving it from its own directory. Bash-3.2
# safe (the docker-host launcher runs on the conductor's machine); the parsing is node, which every launcher
# already needs. Every message names a KEY and a byte count, never a value: the files checked here carry
# GIT_TOKEN and other credentials.
#
# Why: kubectl reads an env file with a 64 KiB per-line bufio.Scanner and ignores the scanner's error, so an
# over-long line silently drops that line and every line after it (GIT_TOKEN among them) while kubectl still
# exits 0. Two checks, run before anything is created:
#   leg_env_guard_cap  <who> <file> <envfile|yaml> <cap-bytes>
#       every entry fits the cap: a whole KEY=value line (envfile) or a value (yaml, Cloud Run's per-variable
#       limit).
#   leg_env_guard_keys <who> <file> <envfile|yaml> [secret-json|secret-json-tee]
#       the set of unique keys written equals the set the consumer will see. With no fourth argument the
#       consumer is emulated by the guard's own parse of the delivered file (a 64 KiB line reader for an env
#       file, a strict `KEY: "value"` reader for the Cloud Run YAML). With `secret-json` the consumer's answer
#       is read from stdin: the JSON of `kubectl create secret generic --from-env-file=<file> --dry-run=client
#       -o json`, whose `.data` keys are what the Secret will hold. `secret-json-tee` does the same and, when
#       the sets match, writes that JSON unchanged to stdout so it can sit inside the create pipe.
# Each returns 0 when the file passes and non-zero (with one line on stderr) when it does not.

# The node half. argv: <mode> <format> <file> [cap]. Output: key names only.
LEG_ENV_GUARD_JS='
const fs = require("fs");
const [mode, format, file, capArg] = process.argv.slice(1);
const SCANNER_MAX = 65536; // bufio.MaxScanTokenSize: a line that, with its newline, does not fit is dropped with the rest
const buf = fs.readFileSync(file);
const raw = [];
{ let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i === buf.length || buf[i] === 10) {
      if (i < buf.length || i > start) raw.push({ bytes: buf.subarray(start, i), newline: i < buf.length });
      start = i + 1;
    }
  }
}
const text = (b) => { let s = b.toString("utf8"); if (s.endsWith("\r")) s = s.slice(0, -1); return s; };
function envKey(line, first) {
  let s = first ? line.replace(/^\uFEFF/, "") : line;
  s = s.replace(/^\s+/, "");
  if (!s || s[0] === "#") return null;
  const eq = s.indexOf("=");
  return eq === -1 ? s : s.slice(0, eq);
}
const YAML_STRICT = /^([A-Za-z_][A-Za-z0-9_]*): "([^"\\]*)"$/;
function yamlKey(line, i) {
  if (!line.trim() || line.trim()[0] === "#") return null;
  const m = /^([^\s:#][^:]*):/.exec(line);
  return m ? m[1] : "(unparsed line " + (i + 1) + ")";
}
function written() {
  const keys = [];
  raw.forEach((r, i) => {
    const k = format === "yaml" ? yamlKey(text(r.bytes), i) : envKey(text(r.bytes), i === 0);
    if (k !== null && !keys.includes(k)) keys.push(k);
  });
  return keys;
}
function delivered() {
  const keys = [];
  for (let i = 0; i < raw.length; i++) {
    const line = text(raw[i].bytes);
    if (format === "yaml") {
      if (!line.trim() || line.trim()[0] === "#") continue;
      const m = YAML_STRICT.exec(line);
      if (m && !keys.includes(m[1])) keys.push(m[1]);
      continue;
    }
    if (raw[i].bytes.length + (raw[i].newline ? 1 : 0) > SCANNER_MAX) break; // kubectl: silent stop
    const k = envKey(line, i === 0);
    if (k !== null && !keys.includes(k)) keys.push(k);
  }
  return keys;
}
function fromSecretJson(s) {
  const o = JSON.parse(s);
  if (!o || typeof o !== "object") throw new Error("not a manifest");
  return Object.keys(Object.assign({}, o.data || {}, o.stringData || {}));
}
function compare(have) {
  const want = written();
  const missing = want.filter((k) => !have.includes(k));
  const extra = have.filter((k) => !want.includes(k));
  if (missing.length || extra.length) {
    process.stdout.write("missing=" + (missing.join(",") || "none") + " unexpected=" + (extra.join(",") || "none") + "\n");
    process.exit(4);
  }
}
if (mode === "cap") {
  const cap = Number(capArg);
  for (let i = 0; i < raw.length; i++) {
    const line = text(raw[i].bytes);
    let key, size;
    if (format === "yaml") {
      key = yamlKey(line, i);
      if (key === null) continue;
      const m = YAML_STRICT.exec(line);
      const colon = line.indexOf(":");
      size = Buffer.byteLength(m ? m[2] : line.slice(colon + 1).trim().replace(/^"|"$/g, ""));
    } else {
      key = envKey(line, i === 0);
      if (key === null) continue;
      size = raw[i].bytes.length;
    }
    if (size > cap) { process.stdout.write(key + " " + size + "\n"); process.exit(3); }
  }
} else if (mode === "keys") {
  compare(delivered());
} else if (mode === "keys-json" || mode === "keys-json-tee") {
  let s = "";
  process.stdin.on("data", (d) => (s += d)).on("end", () => {
    let have;
    try { have = fromSecretJson(s); } catch { process.stdout.write("unreadable\n"); process.exit(5); }
    compare(have);
    if (mode === "keys-json-tee") fs.writeSync(3, s);
  });
} else {
  process.exit(2);
}
'

leg_env_guard_cap() {
  local who="$1" file="$2" format="$3" cap="$4" out rc=0
  out="$(node -e "$LEG_ENV_GUARD_JS" cap "$format" "$file" "$cap")" || rc=$?
  [ "$rc" -eq 0 ] && return 0
  if [ "$rc" -eq 3 ]; then
    local key="${out%% *}" bytes="${out##* }"
    if [ "$format" = yaml ]; then
      echo "$who: Refusing to start: leg environment entry $key is $bytes bytes, over the $cap-byte per-value cap — no leg launched" >&2
    else
      echo "$who: Refusing to start: leg environment entry $key is $bytes bytes, over the $cap-byte per-line cap — no leg launched" >&2
    fi
  else
    echo "$who: Refusing to start: could not check the leg environment's entry sizes (guard exit $rc) — no leg launched" >&2
  fi
  return 1
}

leg_env_guard_keys() {
  local who="$1" file="$2" format="$3" source="${4:-}" out rc=0 mode=keys
  case "$source" in
    '') mode=keys ;;
    secret-json) mode=keys-json ;;
    secret-json-tee) mode=keys-json-tee ;;
    *) echo "$who: leg_env_guard_keys: unknown source '$source'" >&2; return 1 ;;
  esac
  if [ "$mode" = keys-json-tee ]; then
    # The guard's verdict is captured from node's fd 1; the passed-through manifest leaves on node's fd 3, which
    # is pointed (through fd 4) at this function's own stdout.
    { out="$(node -e "$LEG_ENV_GUARD_JS" "$mode" "$format" "$file" 3>&4)" || rc=$?; } 4>&1
  else
    out="$(node -e "$LEG_ENV_GUARD_JS" "$mode" "$format" "$file")" || rc=$?
  fi
  [ "$rc" -eq 0 ] && return 0
  case "$rc" in
    4)
      local missing="${out#missing=}"; missing="${missing%% unexpected=*}"
      local extra="${out##* unexpected=}"
      echo "$who: Refusing to start: the leg environment would arrive incomplete — missing keys: ${missing//,/, } (unexpected keys: ${extra//,/, }) — no leg launched" >&2 ;;
    5)
      echo "$who: Refusing to start: could not read the key set the consumer would deliver — no leg launched" >&2 ;;
    *)
      echo "$who: Refusing to start: could not check the leg environment's key set (guard exit $rc) — no leg launched" >&2 ;;
  esac
  return 1
}
