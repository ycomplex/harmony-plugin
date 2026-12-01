#!/usr/bin/env bash
# ONE write per call: the launcher pipes two kubectl processes together, and two appends in flight would interleave.
node -e 'require("fs").appendFileSync(process.env.STUB_LOGS + "/kubectl.log", process.argv.slice(1).join("\n") + "\n--END--\n")' -- "$@"
args=("$@")
# drop the leading -n <ns> / --context <c>
while [ "${args[0]:-}" = "-n" ] || [ "${args[0]:-}" = "--context" ]; do args=("${args[@]:2}"); done
# Accept the real client's bounded request flag at any position.
filtered=()
for arg in "${args[@]}"; do case "$arg" in --request-timeout=*) ;; *) filtered+=("$arg") ;; esac; done
args=("${filtered[@]}")
all="${args[*]}"
next() {  # $1 = seq json env var, $2 = counter name -> prints the response for this call
  node -e '
    const fs = require("fs"); const seq = JSON.parse(process.env[process.argv[1]] || "[]");
    const f = process.env.STUB_LOGS + "/" + process.argv[2]; let n = 0;
    try { n = Number(fs.readFileSync(f, "utf8")); } catch {}
    fs.writeFileSync(f, String(n + 1));
    const r = seq.length ? seq[Math.min(n, seq.length - 1)] : null;
    fs.writeFileSync(process.env.STUB_LOGS + "/last-" + process.argv[2], typeof r === "string" ? r : "OBJ");
    process.stdout.write(typeof r === "string" ? r : JSON.stringify(r));
  ' "$1" "$2"
}
case "$all" in
  "get secret "*)
    name="${args[2]}"
    # B-1178: kubectl's own error text for the three ways a secret read fails.
    case ",${STUB_FORBIDDEN_SECRETS:-}," in *",$name,"*) echo "Error from server (Forbidden): secrets \"$name\" is forbidden: User \"system:serviceaccount:harmony-conductor:harmony-conductor\" cannot get resource \"secrets\" in API group \"\" in the namespace \"harmony-legs\"" >&2; exit 1 ;; esac
    case ",${STUB_ERROR_SECRETS:-}," in *",$name,"*) echo "Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout" >&2; exit 1 ;; esac
    case ",${STUB_MISSING_SECRETS:-}," in *",$name,"*) echo "Error from server (NotFound): secrets \"$name\" not found" >&2; exit 1 ;; esac
    exit 0 ;;
  "get storageclass "*)
    echo "storageclass-read" >> "$STUB_LOGS/storageclass-reads"
    if [ -n "${STUB_SC_FORBIDDEN:-}" ]; then echo 'Error from server (Forbidden): storageclasses.storage.k8s.io "harmony-ticket-disk" is forbidden: User "system:serviceaccount:harmony-conductor:harmony-conductor" cannot get resource "storageclasses"' >&2; exit 1; fi
    if [ -n "${STUB_NO_TICKET_SC:-}" ]; then echo 'Error from server (NotFound): storageclasses.storage.k8s.io "harmony-ticket-disk" not found' >&2; exit 1; fi
    exit 0 ;;
  "get serviceaccount "*)
    name="${args[2]}"
    case ",${STUB_MISSING_SERVICEACCOUNTS:-}," in *",$name,"*) exit 1 ;; esac
    exit 0 ;;
  "apply -f -") cat > "$STUB_LOGS/pvc.json" ;;
  "create secret generic "*)
    for a in "$@"; do case "$a" in --from-env-file=*)
      f="${a#--from-env-file=}"; stat -c %a "$f" > "$STUB_LOGS/envfile-mode"; cp "$f" "$STUB_LOGS/envfile-copy"; echo "$f" > "$STUB_LOGS/envfile-path" ;;
    esac; done
    # --dry-run=client -o json: print the manifest. B-1523: .data carries the keys kubectl itself would read —
    # an env file's keys (each value a placeholder, base64 "x"), read like kubectl 1.32 reads it: a bufio.Scanner
    # with a 64 KiB token cap whose error is ignored, so the first line over 65536 bytes (with its newline) and
    # every line after it are dropped silently. --from-file=<key>=<path> contributes <key>.
    # STUB_DRYRUN_DROP_KEY + STUB_DRYRUN_DROP_FROM=<n>: from the n-th env-file dry-run on, that key is missing
    # from .data (a consumer that loses a key between the pre-flight and the real create).
    case "$all" in *"--dry-run=client"*)
      node -e '
        const fs = require("fs"); const name = process.argv[1]; const data = {};
        for (const a of process.argv.slice(2)) {
          if (a.startsWith("--from-file=")) { const v = a.slice(12); const eq = v.indexOf("="); data[eq === -1 ? v.split("/").pop() : v.slice(0, eq)] = "eA=="; }
          if (!a.startsWith("--from-env-file=")) continue;
          const buf = fs.readFileSync(a.slice(16)); let start = 0, first = true;
          for (let i = 0; i <= buf.length; i++) {
            if (i < buf.length && buf[i] !== 10) continue;
            if (i === buf.length && i === start) break;
            if (i - start + (i < buf.length ? 1 : 0) > 65536) break;
            let line = buf.subarray(start, i).toString("utf8").replace(/\r$/, "");
            if (first) line = line.replace(/^\uFEFF/, ""); first = false; start = i + 1;
            line = line.replace(/^\s+/, "");
            if (!line || line[0] === "#") continue;
            const eq = line.indexOf("="); data[eq === -1 ? line : line.slice(0, eq)] = "eA==";
          }
        }
        if (process.argv.some((a) => a.startsWith("--from-env-file="))) {
          const f = process.env.STUB_LOGS + "/envfile-dryruns"; let n = 0;
          try { n = Number(fs.readFileSync(f, "utf8")); } catch {}
          fs.writeFileSync(f, String(++n));
          if (process.env.STUB_DRYRUN_DROP_KEY && n >= Number(process.env.STUB_DRYRUN_DROP_FROM || 1)) delete data[process.env.STUB_DRYRUN_DROP_KEY];
        }
        process.stdout.write(JSON.stringify({ apiVersion: "v1", kind: "Secret", metadata: { name }, data }));
      ' "${args[3]}" "${args[@]:4}" ;;
    esac ;;
  "create -f -")
    body="$(cat)"
    case "$body" in
      *'"kind":"Secret"'*) [ -n "${STUB_SECRET_CREATE_FAILS:-}" ] && { echo 'Error from server (Forbidden)' >&2; exit 1; }
                           printf '%s' "$body" > "$STUB_LOGS/secret.json" ;;
      *) printf '%s' "$body" > "$STUB_LOGS/job.json" ;;
    esac ;;
  "get job "*"jsonpath"*) printf 'uid-123' ;;
  "get job "*"--ignore-not-found"*)
    if [ "${HARMONY_CONFIRM_WORKER_STOP:-}" = 1 ]; then
      [ -z "${STUB_STRICT_READ_FAILS:-}" ] || exit 1
      [ -z "${STUB_STRICT_JOB_PRESENT:-}" ] || echo 'job.batch/x'
      exit 0
    fi
    if [ "$(cat "$STUB_LOGS/last-jobctr" 2>/dev/null)" = "GONE" ]; then :; else echo "job.batch/x"; fi ;;
  "get job "*"-o json")
    r="$(next STUB_JOB_SEQ jobctr)"
    case "$r" in
      ERR) echo "Unable to connect to the server" >&2; exit 1 ;;
      GONE) echo 'Error from server (NotFound): jobs.batch "x" not found' >&2; exit 1 ;;
      GARBAGE) echo "<html>"; exit 0 ;;
      *) printf '%s' "$r" ;;
    esac ;;
  "get pods "*)
    echo "pods-read" >> "$STUB_LOGS/pods-reads"
    r="$(next STUB_PODS_SEQ podctr)"
    case "$r" in
      ERR) echo "Unable to connect to the server" >&2; exit 1 ;;
      GARBAGE) echo "<html>"; exit 0 ;;
      *) printf '%s' "$r" ;;
    esac ;;
  "get pvc "*) printf '%s' "${STUB_PVC_JSON:-null}" ;;
  "get events"*)
    if [ -n "${STUB_EVENTS_FORBIDDEN:-}" ]; then echo Forbidden >&2; exit 1; fi
    printf '%s' "${STUB_EVENTS_JSON:-null}" ;;
  "get jobs "*) printf '%s' "${STUB_JOBS_JSON:-{\"items\":[]\}}" ;;
  "patch secret "*) echo "launcher must not patch secrets (the remote conductor cannot read them)" >> "$STUB_LOGS/PATCH-SECRET"; exit 1 ;;
  "delete job "*) if [ -n "${STUB_DELETE_AUTH_FAILS:-}" ]; then echo 'Unauthorized' >&2; exit 1; fi
    if [ -n "${STUB_DELETE_FAILS:-}" ]; then echo 'Error from server (Forbidden)' >&2; exit 1; fi ;;
  *) echo "stub kubectl: unhandled: $all" >&2; exit 9 ;;
esac
