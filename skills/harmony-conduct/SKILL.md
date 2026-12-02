---
name: harmony-conduct
description: The Guided-mode entry point: drive one ticket through the gate sequence end to end. Default = pause at every gate for the human's decision (controlled). Optional per-run delegation — `--pause-at <gate>` (auto-advance up to a gate), `--unattended` (auto-advance to the hard floor), or `--escalate` (auto-advance, but surface any gate genuinely worth a human opinion). A non-discretionary risk-class FLOOR (auth / data-migration / irreversible-destructive / shared-core) PAUSES a delegated gate for a human in `--escalate`; in `--unattended` and the auto-advanced prefix of `--pause-at` it does NOT pause mid-run — it is recorded and SURFACED on the release brief (the hard floor at release+verify already covers irreversibility). Triggers on "conduct B-123", "harmony conduct", "run B-123 through the flow", "drive this ticket to verified". The conduct loop orchestrates the plumbing BETWEEN gates; at a controlled gate it hands the decision to the human, and an auto-advanced gate still records the SAME Accepted decision a controlled run would. `--one-shot` (the conductor's worker flag, orthogonal to the mode selector) advances one leg and exits at the next human pause WITHOUT arming the watch — the conductor owns watching.
capabilities: harmony-mcp read shell:node
allowed-tools: mcp__harmony__* Read Grep Glob Bash(node *)
---

# Harmony Conduct (conduct loop — B-458 phase 2a controlled core + B-489 phase 2b autonomy selector + B-485 browser auto-pickup + B-493 phase 2c risk-class floor & --escalate + B-500 auto-watch by default + B-506 Decomposed split-umbrella branch + B-519 revise-scope / back-up + B-516 floor scoping: pause only in --escalate, release-brief signal otherwise + B-693 --one-shot worker exit)

The conduct loop. Given a ticket and a "go", it drives the whole gate sequence
(clarify → decompose → design → plan → build → release → verify) by delegating to the existing gate
skills **in lifecycle order**, automating the drudgery of hand-invoking `/harmony-plugin:harmony-next`
at each step into one continuous loop.

`harmony-conduct` is the **generalization of `harmony-next`** (agent-model §5): instead of pulling one
awaiting item and stopping, it loops over the forward path. The **controlled** route (the default, no
flag) is **not** a new decision surface — every gate still drafts and `compose_brief`s exactly as today,
and the human still answers through the existing brief surface (web UI Accept/Defer/feedback, or the gate
skill's accept/edit/iterate/`discuss <remark>` — B-461). Phase 2b adds an **opt-in per-run delegation selector** that lets the human
hand specific *early* gates to the conduct loop for the run; it does not change the controlled default and it
never crosses the hard floor (release + verify stay human). Phase 2c (B-493) adds two things on top: a
**non-discretionary risk-class FLOOR** that flags *any* delegated gate whose subject touches a
high-consequence class (auth / data-migration / irreversible-destructive / shared-core), and a 4th mode,
**`--escalate`**, which auto-advances like `--unattended` but **surfaces any gate the conduct loop judges
genuinely worth a human opinion**. Phase B-516 **scopes the floor's pause**: the floor **PAUSES a delegated
gate only in `--escalate`**; in `--unattended` and the auto-advanced prefix of `--pause-at` a non-empty
`risk_classes` does **NOT** pause mid-run — it is **recorded and surfaced on the release brief** instead.
The rationale: nothing executes irreversibly before release, and the **hard floor (release + verify)
already covers irreversibility** — a mid-run floor pause would override the human's explicit `--unattended`
control choice for no safety gain. Neither weakens the controlled default or the hard floor.

> **Why this skill declares NO `disallowed-tools` (B-1114, 2026-10-13).** It used to revoke `Write`,
> `Edit` and `NotebookEdit` to say "the conduct loop never edits code". Claude Code now applies an invoked
> skill's `disallowed-tools` to the REST of the headless session, subagents included, overriding
> `--dangerously-skip-permissions` and the `harmony-build` agent's `permissionMode` — so every conductor
> build leg, which enters through this skill before delegating to start-work / `harmony-build`, was
> denied Edit in every context (B-1108 ×2, B-1105 on 2026-10-12/13). The conduct-loop-never-edits rule is
> prose below, enforced by delegation, never by a tool revocation on the worker's launch path. The
> discovery skills keep their own revocations: they never precede a build in the same session.

## The contract this skill obeys (founder-locked — do not relitigate)

1. **The default route NEVER changes itself.** A bare `harmony-conduct <ticket>` (no flag) is **controlled**:
   it surfaces every gate's brief and **PAUSES**. The system never decides on its own to delegate a gate.
   Delegation only happens when the **human passes an explicit flag** for *this run*. There is no "this
   looks minor, I'll just run it" — auto-advance is the human's conscious per-run choice, never the
   conduct loop's inference.
2. **It orchestrates only the *plumbing between* gates.** The conduct loop delegates to a gate skill, lets
   that skill draft + compose the brief. At a **controlled** gate it then **stops and hands the decision to
   the human** (the human's accept/defer/edit lives in the web UI or the gate skill — see §controlled
   pause). At a **delegated (auto-advanced)** gate it **synthesizes the human's "accept"** and routes it to
   the owning gate skill's accept path — the exact same routing the controlled flow uses when a human types
   "accept" — so the gate's decision is *recorded identically*; only the human pause is skipped.
3. **The HARD FLOOR is always human, regardless of any flag or dial.** The workspace safety rails — the
   **release** gate (merge + deploy: one-way, irreversible) and the **verify** gate (Deployed→Verified) —
   are NEVER auto-resolved by the conduct loop. Even `--unattended`/`--escalate` pause at release and at
   verify. One-way / irreversible decisions always surface for a human.
3a. **The RISK-CLASS FLOOR is non-discretionary and dial-independent — and B-516 scopes WHERE it pauses.**
   Before auto-advancing ANY delegated gate, the conduct loop reads `risk_classes` from `get_task` (a
   deterministic, conservative detector — auth / data-migration / irreversible-destructive / shared-core —
   over the ticket text + active brief, and over changed paths when known). What a non-empty `risk_classes`
   does depends on the mode:
   - **In `--escalate`:** the conduct loop **surfaces the gate + PAUSES + ANNOUNCES which class tripped it** —
     non-discretionarily, regardless of the dial level or any `--escalate` judgment that the gate is
     "routine". The floor sits **underneath** the `--escalate` judgment (it pauses a gate the judgment would
     call routine). This is the floor's original B-493 pause behaviour, and it is preserved unchanged for
     `--escalate`.
   - **In `--unattended` and the auto-advanced prefix of `--pause-at`:** a non-empty `risk_classes` does
     **NOT** pause the run mid-flight (**no exceptions — not even `irreversible-destructive`**). The
     conduct loop **records** the classes and **surfaces them on the release brief** (§4's release-brief signal)
     so the human sees them at the hard floor. *Rationale (B-516):* nothing executes irreversibly before
     release; the **hard floor at release + verify already floors irreversibility for a human**, so a mid-run
     floor pause here adds no safety and overrides the human's explicit `--unattended` control choice. The
     human chose to auto-advance the forward gates; the floor's job is done by carrying the signal to the
     release decision they already retained.

   The floor is still **additive and never removes a pause** — it does not change the controlled default
   (controlled already pauses everywhere) or the hard floor. It is computed identically in every mode (from
   `risk_classes`, recomputed each re-read); only the *response* differs: pause in `--escalate`, release-brief
   signal in `--unattended`/`--pause-at`.
4. **The workspace Agent-Trust dial is a restrict-only CEILING.** A per-run flag can only delegate what the
   dial permits. A `cautious` dial is a **kill-switch**: it forbids ALL delegation — the run goes fully
   controlled and the conduct loop **announces** that the workspace dial overrode the flag (never a silent
   no-op). `balanced` and `autonomous` both permit per-run forward delegation. The dial can only *restrict*
   the per-run flag, never *expand* it.

**Conduction worker authority (B-1364).** A worker never resolves or reshapes its own controlled
brief as the orchestrator or a human. An operator note or elicitation answer saying who accepts
is not permission to perform their decision: file the brief, iterate on feedback, or elicit, then
pause for the named decision-maker. Never claim `agent-synthesized:orchestrator`, `human-in-session`
or `human-in-browser` from a worker. The shared plugin handlers refuse and audit those attempts.
Explicitly delegated gates remain the exception: follow the delegation test and owning skill's
accept path using `agent-synthesized:<mode>` (including `override`), with all existing gate floors.
The worker must not infer delegation from the provenance it supplies.

## State-driven and resumable — the loop's memory is the ticket row

The conduct loop holds **no lifecycle state in the session**. The loop's entire memory is the ticket row
(`workflow_state`, `workflow_activity`, `awaiting_human_input`, `awaiting_human_reason`,
`awaiting_human_ref`, the `stale` flag, and the active brief). Re-running `/harmony-plugin:harmony-conduct
<ticket>` reconstitutes everything from `get_task` and resumes from the ticket's current state — whether the
previous session was closed, the human answered in the web UI, or the ticket advanced by some other path.
This works for the same reason `resolve_brief` is idempotent: each loop iteration is a pure function of
the ticket row, so it is **idempotent and stateless between pauses**. No new schema, no session file.

**The per-run mode (controlled / `--pause-at <gate>` / `--unattended` / `--escalate`) is the ONE piece of
run-scoped intent the ticket row does NOT carry** — it is supplied by the human's invocation each time. On a
re-run without a flag the conduct loop is controlled again (the safe default); to resume an
unattended/partial/escalate run the human re-passes the flag. (The risk-class floor needs no persistence
either — it is recomputed from `risk_classes` on every re-read, so it survives a session boundary
automatically.) The conduct loop never persists a delegation choice — there is nowhere it could,
and persisting it would let the system delegate a future run the human didn't authorize.

## Flow

### 0. Leg start — write the conduct-session breadcrumb (B-870)

**Before anything else in a run, write this session's conduct breadcrumb.** It is what tells the
mechanical turn-end gate (§4f) that THIS session is driving a ticket, and it is the only thing that
distinguishes a conducted session from an ordinary one. Write it once, at leg start, as soon as you have
resolved the target ticket in §1 — every subsequent leg of the same conduction rewrites it.

```bash
node "${CLAUDE_PLUGIN_ROOT}/dist/bin/harmony.js" conduct breadcrumb \
  --task "<resolved ticket uuid>" --ticket "<visual ticket id>" --session-id "<session_id>"
```

The command stamps `started_at` from its own clock and atomically writes the complete breadcrumb;
never type a timestamp or hand-write the JSON. Run it on EVERY leg pickup, including a resumed runtime
session. It is local-only and never creates a conduction. Use the explicit checkout CLI path above,
not a potentially older `harmony` on PATH. A write failure is best-effort: continue as below.


- **`<session_id>` is this Claude Code session's own id** — the plugin's `SessionStart` hook reports it in
  context at session start ("Harmony conduct-session id: …", with the exact path to write) and also leaves
  it at `${HARMONY_HOME:-$HOME/.harmony}/conduct-sessions/current-session`. Use the reported id; the file's
  NAME and its `session_id` field must be the same id, or the gate ignores the breadcrumb (a mislabelled
  breadcrumb never blocks anyone — it degrades to "not conducting").
- **It is deliberately NOT `.harmony-task.json`.** That file is written by `start-work` at the **build**
  gate, into a worktree root: it does not exist during clarify / decompose / design / plan, and a stale copy
  sitting in the cwd can name a completely different ticket. The breadcrumb lives under `~/.harmony`, is
  keyed by session, and covers the WHOLE conduction, not just the build gate.
- **If you cannot write it, continue anyway.** The breadcrumb arms a backstop; it is not a precondition for
  conducting. A missing breadcrumb only means this session's turn-ends are ungated.

### 1. Parse the per-run mode, then resolve the dial ceiling + the target ticket

**1a. Parse the invocation flags into a `mode`.** Exactly one of:

- **no flag** → `mode = controlled`. Pause at every gate. (Behaviourally identical to phase 2a.)
- **`--pause-at <gate>`** → `mode = partial`, with a `pauseAt` gate. Auto-advance every gate *before*
  `<gate>`, then revert to controlled *at* `<gate>` and every gate after it. `<gate>` must be one of:
  `clarify`, `decompose`, `design`, `plan`, `build`, `release`, `verify`. (In the auto-advanced *prefix*, a
  risk-class hit does **not** pause — it is recorded and surfaced on the release brief, §3a/§4. At `<gate>`
  and after, every gate is controlled anyway.)
- **`--unattended`** → `mode = unattended`. Auto-advance every forward gate up to the hard floor (pause at
  release and at verify). A risk-class hit on a forward gate does **not** pause the run mid-flight (B-516);
  it is recorded and surfaced on the release brief so the human sees it at the hard floor.
- **`--escalate`** → `mode = escalate` (B-493, phase 2c). Auto-advance like `--unattended` (every forward
  gate up to the hard floor), **except** that before auto-advancing a forward gate the conduct loop forms a
  qualitative *"is this gate genuinely worth a human opinion?"* judgment over the gate's drafted brief
  (see *The escalate judgment* below). Worth it → surface + pause (the gate reverts to controlled for this
  run); not worth it → decide-and-record via the owning gate skill's accept path (the same write
  `--unattended` uses). The risk-class floor (§3a) sits **underneath** the judgment: a risk-class hit
  floors a gate even when the judgment says "routine".

**Orthogonal to the mode selector — `--one-shot` (B-693, the conductor's worker flag).** Alongside the mode
(any of the above, or no flag), the invocation may carry **`--one-shot`**: advance one leg — run to the
next human-required pause — then **exit without arming the §4c watch** (the Conductor owns
watching; see the daemon spec §4.1 / B-696). It is **NOT a fifth mode**: it changes what happens **AT** a
human pause (exit vs arm-and-wait), never **WHICH** gates pause — the run behaves gate-for-gate with
**identical gate behaviour** to the same invocation without the flag, so "one leg" is mode-dependent by
construction: one gate in controlled, up to the hard floor under `--unattended`. It is never implied — a
conductor-fired worker passes it explicitly. The suppression itself lives at §4c's step-0 guard (the sole
poll.js spawn site); what the exit leaves behind is *The one-shot exit contract* (after §4c).

Validation (do this BEFORE touching the ticket):

- `--pause-at`, `--unattended`, and `--escalate` are **mutually exclusive**. If more than one is present →
  **ERROR** and stop.
- An **unknown / misspelled** flag (e.g. `--escalte`, `--unattnded`) → **ERROR** and stop. *Never* treat an
  unrecognized flag as a delegating mode or silently fall back to controlled — print the allowed flags and
  stop.
- An **unknown / misspelled** `<gate>` for `--pause-at` → **ERROR** and stop. *Never* treat an
  unrecognized gate as "delegate everything" or silently fall back to controlled — print the allowed gate
  list and stop. (Silently delegating on a typo is exactly the contract-1 violation this guards.)
- Absence of any flag ⇒ controlled. This is the only default; the conduct loop never selects delegation on
  its own.
- **`--one-shot` is exempt from the mutual-exclusivity rule** (it is not a mode — it composes with any
  mode or none), but it gets the same misspelling strictness: `--oneshot`, `--one-sht`, etc. → **ERROR**
  and stop, never a silent ignore.

Note that `--pause-at release` and `--pause-at verify` are *expressible* but redundant with the hard floor
(release/verify are never auto-advanced anyway). They are accepted (they correctly auto-advance everything
before the floor); just be aware the floor already enforces the pause there.

**1b. Resolve mode + the dial ceiling.** Call `mcp__harmony__get_project` — **at the top of the run AND
again on every iteration of the loop below, never once per run** (B-892: the `environment` block this call
returns is resolved live from the run's `conductions.run_config` row, so an operator who edits this run's
options mid-conduction reaches the leg at its next gate boundary; the mode/dial half is stable, so the
effective-mode ANNOUNCEMENT below still happens once, at the run start). If `mode !== 'opinionated'`,
stop — the conduct loop drives the Guided-mode lifecycle (Freeform-mode projects use the normal board, not
clarify→decompose→design→…). `get_project` now also returns `agent_trust` (the owning workspace's dial,
resolved): `agent_trust.level` ∈ `{cautious, balanced, autonomous}` (empty `{}` dial ⇒ `balanced`). **B-743:**
`get_project` also returns an `environment` block carrying `conduction_id` and `operator_note` — this run's
`HARMONY_CONDUCTION_ID` and `run_config.note` (already base64-decoded/parsed server-side; see
src/tools/environment.ts's `resolveEnvironment`), both `null` outside a conduction. **B-773:** the SAME
`environment` block also carries `auto_approve_gates` — this run's `run_config.auto_approve_gates`
(`string[] | null`, resolved server-side via `src/config/run-config.ts`'s `getAutoApproveGates`, `null` when
absent/empty/unparseable — the identical best-effort convention `operator_note` already uses), read at the
SAME call. Resolve it into an `overrideGates` set (empty when `null`) — this run's per-run, per-gate
auto-approve override, consumed by **step 2a** of *The delegation test* below. This skill's own
`allowed-tools` carries no GENERAL `Bash` — only the narrow `Bash(node *)` grant B-772 round 2 added
for the model-switch loop's CLI accessor (step 1d below) — so an ordinary env var still reaches this
loop only through an MCP tool boundary like this one, never a direct shell read outside that one
narrow grant. **Capture all three values at the GATE BOUNDARY — this iteration's `get_project` call — and
hold that capture for the duration of THIS gate** (*step 2a* and *step 4a* below use it), then re-capture at
the next iteration's boundary. They are no longer fixed for the run (B-892): the human can edit this run's
note or auto-approve selection mid-conduction and it takes effect at the NEXT gate. Never re-read them
part-way through a gate — one gate decides on one consistent snapshot.

Apply the dial **ceiling** to the parsed per-run `mode`:

- **`agent_trust.level === 'cautious'`** (the kill-switch — `autoAdvances == []`): the dial forbids ALL
  delegation — **including `--escalate`** and **including a per-gate `auto_approve_gates` override (B-773)**.
  **Override the per-run mode to `controlled`**, **treat `overrideGates` as EMPTY for the rest of the run**,
  and **ANNOUNCE** both plainly, e.g.: *"This workspace's Agent-Trust dial is set to **cautious**, which
  forbids delegation — I'm ignoring `--escalate` and your `auto_approve_gates` selection of **<gate,
  gate>** and running <ticket> fully controlled (pausing at every gate). Raise the dial to balanced or
  autonomous in workspace settings to allow per-run delegation."* (Omit the `auto_approve_gates` clause
  when `overrideGates` was empty to begin with — nothing to name.) Never silently drop either. (`--escalate`
  is delegation-with-an-escape-hatch, not a softened controlled run, and a per-gate override is a
  finer-grained *channel* for the same delegation the dial governs — the cautious kill-switch vetoes both
  exactly as it vetoes `--unattended`: the dial can only *restrict*, never let a more specific flag re-open
  what it closed, contract 4's ceiling invariant.)
- **`release_delegate` (B-1257) — a delegation of the RELEASE accept, resolved with the same ceiling.**
  `environment.release_delegate` (`'orchestrator'` | `null`, this iteration's `get_project`, captured at
  the gate boundary like `overrideGates`) names the orchestrator seat as the one that may accept release
  for this run. **`cautious` vetoes it exactly as it vetoes `auto_approve_gates`:** treat it as `null`
  for the rest of the run and ANNOUNCE it (*"…ignoring this run's `release_delegate` — a cautious dial
  forbids delegation; release needs a human accept"*). The conduct loop does **not** synthesize or
  auto-advance release on the strength of this field — release stays a hard-floor pause (§4); the field
  only tells `finish-work` O1 that an `agent-synthesized:orchestrator` accept, made by the seat, **is**
  the release decision (never re-file a release brief on provenance alone). It never touches verify, and
  it never makes release auto-advance in any mode.
- **`agent_trust.level === 'balanced'` or `'autonomous'`**: the dial permits per-run forward delegation,
  including `--escalate` and a per-gate `auto_approve_gates` override — honour the parsed `mode` and
  `overrideGates` as-is. (In v1 the dial does not further gate *which* forward gates may be delegated beyond
  the cautious kill-switch; the per-run flag/override governs that. release/verify stay human regardless of
  the level, so the dial's release/verify auto-advance classes are moot here. The risk-class floor (§3a) is
  computed under *all* permitted modes and at every level — it PAUSES in `--escalate` and is carried to the
  release brief in `--unattended`/`--pause-at`/an override-eligible gate, B-516/B-773.)

A ticket id is **required** — `/harmony-plugin:harmony-conduct <ticket> [--pause-at <gate> | --unattended | --escalate] [--one-shot]`.
(Conducting picks a *specific* ticket to its terminal state; that is different from
`/harmony-plugin:harmony-next`, which pulls whatever is top of the queue.) If no ticket was named, ask for
one and stop.

`mcp__harmony__get_task({ task_id })`. Note the starting `workflow_state` and report the **effective mode**
(after the dial ceiling), e.g.:
- controlled: *"Conducting <ticket> from <state>. I'll pause at every gate for your decision."*
- partial: *"Conducting <ticket> from <state> — auto-advancing through every gate before **<pauseAt>**, then
  pausing at **<pauseAt>** and every gate after for your decision. (Auto-advanced gates still record their
  decision as Accepted.)"*
- unattended: *"Conducting <ticket> from <state> unattended — auto-advancing every forward gate, then pausing
  at **release** (merge + deploy) and **verify** for your decision, which always require a human. If a
  forward gate touches a risk class (auth / data-migration / irreversible/destructive / shared-core) I won't
  stop mid-run — I'll carry it onto the release brief so you see it at the release gate."*
- escalate: *"Conducting <ticket> from <state> with `--escalate` — auto-advancing forward gates, but pausing
  on any gate I judge genuinely worth your opinion, on any gate that trips the risk-class floor (auth /
  data-migration / irreversible-destructive / shared-core), and always at **release** and **verify**.
  (Auto-advanced gates still record their decision as Accepted.)"*

**Whenever `overrideGates` (the resolved `auto_approve_gates` set from `environment.auto_approve_gates`,
§1b) is NON-EMPTY, the mode announcement above MUST also NAME the override-selected gates** — layered on
top of whichever mode wording otherwise applies, regardless of which run-mode flag (or none) was passed.
This is additional to the mode line, never a replacement for it. For example, a bare `controlled`
invocation (no flag) with `auto_approve_gates: ["decompose", "design"]` announces something like:

> *"Conducting <ticket> from <state>. I'll pause at every gate for your decision, except: **decompose**,
> **design** — auto-approved by this run's configuration."*

The same naming applies on top of `partial`/`unattended`/`escalate` wording when `overrideGates` is
non-empty for that run — always name the gates, never just say "some gates are auto-approved."

Note the floor's behaviour once up front, matched to the mode: in **`--escalate`** say *"I'll also pause —
regardless of judgment — on any gate whose subject touches auth, a data migration, an irreversible/destructive
change, or a shared-core module."*; in **`--unattended`/`--pause-at`** say *"A risk class on a forward gate
won't stop the run — I'll surface it on the release brief so you review it at the hard floor."*

When the run carries **`--one-shot`**, append the worker notice to the report: *"One-shot: I'll exit at
the first human pause instead of watching — the conductor (or you) re-fires the next leg."*

### 2. The loop

Repeat the following until a **TERMINAL** or **PAUSE** condition is reached (see *§5. Terminal conditions*):

1. **Re-read the ticket, then render the progress overview.** `mcp__harmony__get_task({ task_id, view:
   'meta' })` at the TOP of every iteration — never trust a cached copy. Read `(workflow_state,
   workflow_activity, awaiting_human_input, awaiting_human_reason, awaiting_human_ref, stale)`. **Lean
   re-read discipline (B-684):** the FIRST pickup of a run (the initial §1 read) and the VERIFY gate
   always fetch FULL; every subsequent step-1 re-read and post-mutation confirm goes lean (`view:
   'meta'`) — and REFETCH FULL when `content_updated_at` has moved past the last full read.
   (`content_updated_at` bumps on tasks-row content edits — title, description, status, priority,
   assignee, epic/cycle/milestone, due_date, archived, field_values — but NOT on gate advances and NOT
   on acceptance-criteria/test-case/checklist/label edits, which live in separate tables; that is safe
   because the AC/test consumers — the gate skills — always do their own full/dedicated reads. It is
   deliberately NOT keyed on `updated_at`, which moves on every advance and would force a full read at
   every gate.) **Immediately after the
   re-read, regenerate and render the progress overview from the ticket row** (see *The progress overview*
   below). This happens on **every** iteration so the checklist always reflects the just-read state.

1a. **On EVERY leg pickup and iteration, release an open incident BEFORE anything else (B-1452).** When
   step 1's row carries an `active_exchange`, read it with `mcp__harmony__get_elicitation({ task_id })`.
   If its `trigger` is not `'incident'`, do nothing here. If it is `'incident'`, this runs before 1b, 1c,
   1d and all gate routing, and no gate work happens until it is released:
   - **Latest round unanswered** (`awaiting_human_input` true): an ordinary elicitation pause, ALWAYS
     wait — go straight to step 2's `elicitation-round` handling (surface the round, then wait / exit).
   - **Latest round answered:** read the answer to its `release` question (the round's only question).
     Compare its `text`, trimmed and case-insensitive:
     - **`resume`** → `mcp__harmony__conclude_elicitation({ exchange_id, outcome: 'converged' })`, then
       continue the loop normally at step 1b.
     - **`stop`** → `mcp__harmony__conclude_elicitation({ exchange_id, outcome: 'converged' })` (so a later
       unpark does not re-read the same answer and park again), then
       `mcp__harmony__add_comment({ task_id, content: "Parked: the human answered \"stop\" to the incident (credential exposure) — <the round's context_line>. The incident is the reason." })`,
       then `mcp__harmony__advance_workflow({ task_id, activity: 'parking' })`, and end the turn.
     - **anything else** (another word, a skip, an empty answer) → file the release question again:
       `mcp__harmony__file_elicitation_round({ exchange_id, context_line: <the previous round's
       context_line>, questions: [<the previous round's release question, verbatim>] })`. A round on an
       incident exchange keeps the incident marker automatically. Then pause exactly as at step 2.
   A conduction worker can never answer an incident round itself (`submit_elicitation_answers` and a
   `prior_answers` echo are refused), and never concludes one before a human answered it. If THIS leg
   is the one that exposes a credential, follow the **Incident protocol** below.

1b. **On the FIRST pickup of a run, consume any side effect a resolution left outstanding (B-747 — the
   leg-start consume).** §4c's consume branches only exist *inside a live watch's poll-exit*. A conductor leg
   exits at its pause, the human resolves in the browser with nothing watching, and the conductor fires a
   NEW leg — which starts here, at step 1, and routes straight to the next forward gate. Nothing would
   ever run the outstanding side effect. That is the operative route by which a clarified ticket reaches
   build with no acceptance criteria, so this check is not belt-and-braces.

   Run it **once per run, on the first pickup only** (not every iteration — later iterations are covered
   by the live watch), and only when `workflow_state` is past `Clarified`:

   ```
   const refs = mcp__harmony__list_ticket_knowledge({ task_id })
   const clarification = refs.find(r => r.type === 'specification' && r.status === 'Accepted')
   const activity = mcp__harmony__list_activity({ task_id })
   const resolved = activity.find(e =>
     e.event_type === 'brief_resolved' && e.metadata?.reason === 'clarification-draft')
   const comments = mcp__harmony__list_comments({ task_id })
   // Exact brief_id match on the marker line — never fuzzy text matching against rendered brief prose.
   // Keyed on the clarification BRIEF's own id (resolved.metadata.brief_id), never
   // the clarification specification decision's id (a different id space — the DECISION, not the brief
   // that produced it; see harmony-clarify/SKILL.md §5 and harmony-design-decide/SKILL.md §2b for
   // the corrected B-744 key):
   //   AC-FILING-PASS brief_id=<resolved.metadata.brief_id> filed=<N>
   ```

   **No filing-pass record for the clarification ⇒ the acceptance-criteria filing never ran.** Route to
   **`/harmony-plugin:harmony-design-decide <ticket>`'s product-track self-heal** (§2b), which owns the
   filing and writes the record. Reuse that predicate rather than inventing a marker: it is B-744's, it is
   already the interlock between clarify's accept-path and the design self-heal, and a second marker
   could disagree with the first. A record that IS present means the filing already happened — do
   nothing. Then continue to step 2.

   *(This is a plumbing consume, not a gate: it files what a human already authorized by accepting the
   clarification. It advances no state, composes no brief, and needs no pause — so no mode, flag, or
   floor applies. If the clarification carries no proposed set at all, there is nothing to file and the
   build/verify floor is what catches the ticket.)*

1c. **On EVERY leg pickup (not just the first), consume any outstanding B-797 acceptance event BEFORE
   gate routing/floors run.** For the four agent-owned-payload reasons (`clarification-draft`,
   `decomposition-proposal`, `plan-draft`, `design-decision-draft` on the PRODUCT track only), a web
   accept no longer advances `workflow_state` immediately — it snapshots the brief's payload into a
   `pending_acceptance_events` row and defers the advance to `consume_acceptance_event`. Nothing else in
   this loop ever executes that deferred advance, so this check is not belt-and-braces — it is what makes
   the ball actually move:

   ```
   mcp__harmony__consume_pending_acceptance_event({ task_id })
   ```

   Branch on `status`:
   - **`substrate-absent`** → this DB predates the B-797 migration (or the plugin is running ahead of a
     not-yet-promoted schema, B-383). Do nothing — proceed exactly as before this ticket existed.
   - **`none`** → no outstanding event. Proceed to step 2.
   - **`consumed`** → every promised write landed (idempotently) and the deferred advance committed —
     `workflow_state` reflects the new value. **B-888: when the just-settled `reason === 'clarification-draft'`,
     this consume IS the clarification's AC-filing pass** — write its `AC-FILING-PASS` marker HERE, now,
     before looping back. Skipping this is the exact B-888 defect: the design gate's §2b self-heal checks
     for the marker to decide whether filing already ran; finding none (because a browser accept with no
     `harmony-conduct` session watching landed here, at the leg-start consume, and never wrote it), it
     concludes filing never ran and re-files the SAME acceptance criteria via `manage_acceptance_criteria`
     (unledgered) — producing visible duplicates (this happened 4 times in production: B-876, B-878, B-796,
     B-847/B-918). The result now surfaces `reason` and `brief_id` DIRECTLY (B-888) — no `list_activity`
     lookup needed here, unlike 1b's own leg-start consume and harmony-design-decide §2b's self-heal, which
     lack the event object and must recover the id from a `brief_resolved` activity entry:
     ```
     mcp__harmony__add_comment({ task_id, content: `AC-FILING-PASS brief_id=${brief_id} filed=${by_write_kind.acceptance_criterion ?? 0}` })
     ```
     Write it **unconditionally — including when the filed count is `0`** — a silent zero is exactly the
     original B-744 bug's failure mode, so zero must be exactly as loud as N; this mirrors
     `harmony-clarify` §5 branch B's own established `AC-FILING-PASS` convention exactly (same marker
     format, same zero-is-loud rule). For every OTHER `reason` value, no marker is owed at this branch.
     Then, in every case, go back to **step 1** (re-read) so the rest of the loop sees the post-advance
     state.
   - **`payload-unrecognized`** → the event exists but its snapshotted payload is not (yet) in the
     structured shape `consume_pending_acceptance_event` applies (a not-yet-migrated `compose_brief` call
     site — see the ticket for which reasons still owe this wiring). **NEVER treat this as "nothing to
     do"** — that commits a hollow advance under a new name, the exact defect this ticket exists to close.
     The result's own `items` field (B-816) is the VERBATIM snapshot of what the human already
     accepted — carry it into whichever route below runs next; that route's materialization renders
     THESE items (title/content per item) as a **confirm-or-adjust ask**, never re-reads the event via
     `get_task` / `get_pending_acceptance_event`, and never falls back to an open "what did you accept?"
     re-dictation question. Only residue genuinely absent from `items` is a legitimate open question.
     Route to the OWNING GATE SKILL's own materialization for `reason`:
     - `clarification-draft` → `/harmony-plugin:harmony-design-decide`'s B-744 self-heal (§2b) re-files
       the clarify-authored happy-path ACs from the Accepted specification decision when it can locate
       it; when it can't (§2b's own fallback), it presents `items` for confirm instead.
     - `decomposition-proposal` → `/harmony-plugin:harmony-decompose`'s own B-646 existing-child detection
       (`list_subtasks`) confirms/creates the hierarchy idempotently when children are already pre-filed;
       when none are found, it presents the echoed `child_ticket` items from `items` as a
       confirm-then-create ask (§4's existing-child check).
     - `design-decision-draft` (product track) → the product track's own accept step performs its AC
       add/update/delete inline when it runs; its own fallback (§2b) presents `items` for confirm when it
       can't.
     - `plan-draft` → `start-work` SKILL.md O3's plan-draft surface-the-gap route (B-816) — no mechanical
       self-heal exists (this is exactly specimen 6, B-800, closed structurally by step 9's build-gate
       routing below, not by a self-heal here), but the human-facing question is now seeded from the
       echoed `checklist_item` entries in `items` rather than an open re-dictation ask.
     Once the owning gate's materialization is confirmed done, call
     `mcp__harmony__consume_acceptance_event({ event_id: <from the payload-unrecognized result> })`
     directly to commit the deferred advance, then go back to step 1. Never use `advance_workflow` to
     move the ticket past a pending acceptance: since B-1526 it refuses with "Task has a pending
     acceptance event <id> (reason …, activity …) — apply it with consume_acceptance_event …". That
     refusal is expected; the remedy is `consume_acceptance_event`. If the ticket was already moved into
     the event's target state by hand, `consume_acceptance_event` clears the event without a state
     change; on a database without the B-1526 migration it still raises "no transition from … via …
     (event …)", and the operator's repair is then the only way out.
   - **throws `decision-only guard blocked`** (B-833) → the tool has filed a worker-question round and
     left the event pending: surface the round and pause (a clean elicitation pause); once the human has
     answered "drop the proposal", re-run with `skip_blocked_label_add: true`.

   *(Mirrors 1b's shape exactly — a plumbing consume, not a gate: it commits writes a human already
   authorized by accepting. It composes no new brief and needs no pause of its own.)*

1d. **On EVERY iteration, after 1c's consume has settled the ticket's TRUE `workflow_state` — verify THIS
   turn is actually running the model the just-settled gate should run on (B-772 round 2: the in-worker
   model-switch loop).** This is the fix for the original B-772's defect: the conductor resolves+launches a
   leg's model from `workflow_state` **at fire time**, before the leg has consumed any pending 1c event —
   so a leg that consumes an event mid-pickup (e.g. Designed→Planned) would otherwise run the **new** gate
   on the **previous** gate's model. Placing this check HERE, after 1c (which itself loops back to step 1
   on a consume), guarantees it always evaluates the POST-consume gate, never the conductor's pre-consume
   guess. Skipped entirely for `auto_approve_gates`-delegated legs no differently than any other leg — the
   check is per-GATE, not per-mode, so it runs identically whether this gate ends up controlled or
   auto-advanced by step 2/2a below.

   **Skipped entirely when the agent adapter declares no model switch (B-1076).** Ask first:
   `node "${CLAUDE_PLUGIN_ROOT}/dist/bin/harmony.js" agent capability modelSwitch` prints `true` or `false`.
   `false` (an adapter whose worker runs no switch loop) ⇒ proceed straight to step 2; make no `model ...`
   call. Anything else, or an unavailable command ⇒ continue with the check below unchanged. A Codex worker
   answers `true` since B-1148: `resolve-gate` already resolves for this run's adapter, but pass
   `--agent codex` to `request-switch` below so the model is checked against the Codex
   catalog rows (no `--agent` = claude-code, unchanged).

   ```
   RUNNING_MODEL="$(node "${CLAUDE_PLUGIN_ROOT}/dist/bin/harmony.js" model running-model)"
   ```

   If the ticket's `waiting_on` is a `model-handoff` whose `ref` equals `RUNNING_MODEL`, consume it before
   gate work: `mcp__harmony__update_task({task_id, field_values:{waiting_on:null}})` and add
   `WAITING-ON-CONSUMED ref=<RUNNING_MODEL>`. This prevents the daemon from applying the one-shot override
   to later gates. Other wait kinds are untouched.

   **`RUNNING_MODEL` empty ⇒ skip this entire step, proceed to step 2.** An empty result means this
   deployment's launch profile never rendered `{model}` into the minted env at all (an older conductor build,
   or a profile that hasn't adopted B-772) — there is no baseline to compare against, and nothing to
   switch away from. This is round 1's own opt-out path, preserved byte-for-byte: no `HARMONY_MODEL` ⇒ no
   model-awareness whatsoever, exactly as before this ticket existed.

   Otherwise, resolve what the just-settled gate SHOULD run on — the identical `resolveGatePhase` +
   `getModelForGate` chain the conductor's fire-time guess uses (`src/config/run-config.ts`), but invoked
   fresh, now, off the ticket row step 1 just re-read (not the conductor's stale pre-consume snapshot):

   ```
   WANTED_MODEL="$(node "${CLAUDE_PLUGIN_ROOT}/dist/bin/harmony.js" model resolve-gate "<workflow_state>" --activity "<workflow_activity>")"
   ```

   using the SAME `(workflow_state, workflow_activity)` step 1 just re-read this iteration (post-1c). This
   call reads this worker's own `run_config` env exactly as the conductor does, so a per-gate override or a
   run-wide default in `run_config.model` is honored identically — it degrades to the pinned per-deployment
   default, never throws, on a malformed run_config (see the CLI command's own doc comment).

   - **`WANTED_MODEL === RUNNING_MODEL` → nothing to do.** Proceed to step 2 as normal.
   - **`WANTED_MODEL !== RUNNING_MODEL` → request the switch, capturing its exit code:**

     ```
     node "${CLAUDE_PLUGIN_ROOT}/dist/bin/harmony.js" model request-switch "<WANTED_MODEL>"
     ```

     Capture its stderr too: on a refusal it prints one line naming the alias, the runtime and every
     catalog row of that runtime (inactive ones marked ` (inactive)`), which the park comment below quotes.

   - **Exit 0 (the worker has an explicit handoff consumer) → declare the handoff, then END THE TURN.**
     Run `harmony wait declare --task <ticket> --kind model-handoff --ref <WANTED_MODEL>`
     to save the marker and comment together (timestamps and retry ceiling are automatic). Do no gate work. The container consumes its local request and exits; the daemon immediately
     launches a fresh leg with this alias in that gate's effective `run_config`, then the next pickup
     clears `waiting_on` and continues the gate. This is an explicit consumer capability, not an adapter
     identity check.
   - **Exit 2 (no handoff consumer) → do not write a wait marker.** The CLI has already printed a one-line
     warning naming the requested alias, current model and reason. Continue this gate on the current model.
   - **Exit 1 → REFUSED.** The alias is not in the live model catalog for this runtime (an inactive offer
     named explicitly is accepted, B-1349), B-881. Do not silently end the turn. PARK, mirroring
     `start-work`'s build-failure path: add a comment quoting the refusal line, then
     `mcp__harmony__advance_workflow({ task_id, activity: 'parking' })`, and end the turn.
     - **Non-zero exit (REFUSED — `<WANTED_MODEL>` is not in the live model catalog for this runtime (an
       inactive offer named explicitly is accepted, B-1349), B-881) → do
       NOT silently end the turn.** This used to just end the turn regardless of the command's exit code —
       on a refusal that left the conductor spinning with no authored reason until B-792's no-progress timeout
       eventually caught it (the silent-spin defect). Instead, PARK — mirroring `start-work`'s own
       build-failure park path (that SKILL.md's FAILURE PATH: comment the reason, THEN park, in that
       order):
       1. `mcp__harmony__add_comment({ task_id, content: "Model switch refused — <request-switch's refusal line, verbatim>." })` —
          the refusal line already names BOTH the offending alias and the runtime's catalog rows, so a
          human can fix either side (add the alias to `model_catalog`, or repoint `run_config.model` at
          a row it lists) without forensics.
       2. `mcp__harmony__advance_workflow({ task_id, activity: 'parking' })`.
       Then end the turn. This is a genuine no-progress condition for THIS leg — re-running it changes
       nothing until a human acts on one of the two sides named in the comment.

   *(This step is plumbing, not a gate, exactly like 1b/1c: it decides nothing a human didn't already decide
   via `run_config.model` — it only enforces that decision lands on the right leg. It composes no brief and
   needs no pause of its own, EXCEPT on a switch refusal, which is a genuine park with an authored reason.)*

2. **If the ticket is already awaiting a human decision → handle per mode.** First check the reason:

   **`awaiting_human_reason === 'elicitation-round'` → NOT a brief, NOT a gate decision — ALWAYS wait
   (B-462).** An elicitation exchange has the ball with the human (questions filed by a gate skill via
   the B-645 engine). **Elicitation pauses are ORTHOGONAL to delegation:** there is no brief to accept
   and nothing to synthesize — the round's answers exist only in the human's head, so NO mode
   (`--pause-at`, `--unattended`, `--escalate`) auto-advances past an open exchange; delegation covers
   decisions, never the human's answers. Surface the round (render the last round from
   `get_elicitation` as prose, per the owning gate skill's terminal parity), then **arm the §4c watch
   and end the turn** exactly as at a controlled pause (in `--one-shot`, §4c's step-0 guard exits the
   run here instead of arming — same surface, no watch). The poll classifies a web submit as
   **`answers-landed`** (consume case 4 below); a terminal answer is a normal in-session exit.

   Otherwise `awaiting_human_input` set means a gate has already drafted a brief. There is one active
   brief per task, so do **NOT** run another gate on top of it. Run *The delegation test* below — which checks, in order, the cautious
   kill-switch, the hard floor (release/verify), the **per-gate `auto_approve_gates` override** (step 2a,
   B-773), the **`--escalate` risk-class floor** (`risk_classes`
   non-empty, in `--escalate` only — B-516), the `--escalate` judgment, and finally the mode table — to
   decide whether this gate is **delegated (auto-advanced)** or **controlled (pause)** for this run. When
   `risk_classes` is non-empty on an auto-advanced gate, **record the classes for the release-brief signal**
   (§4's release-brief signal) regardless of mode:
   - **Controlled / `--escalate`-floored / escalate-surfaced gate** → go to *§4. Surface the brief + pause*.
     This covers the resume case (a re-run that finds an unresolved brief at a controlled gate), a gate the
     risk-class floor tripped **in `--escalate`**, and a gate the `--escalate` judgment flagged as worth a
     human opinion.
   - **Delegated (auto-advanced) gate** → go to *§4b. Auto-advance*: synthesize the human's accept and
     route it to the owning gate skill's accept path, then continue the loop. NEVER auto-advance a
     release/verify gate (hard floor) — it always falls to *§4. Surface the brief + pause* regardless of mode
     or dial. A non-empty `risk_classes` on a forward gate is auto-advanced in `--unattended`/`--pause-at`
     (its classes recorded for the release brief), and floored to *§4* only in `--escalate`.

3. **If the ticket is `stale` → PAUSE and route to the patch author.** A superseded knowledge decision
   has put the ticket out of sync (state-machine §6.4). This is a human decision, not a forward gate, and
   it is **never** auto-advanced (not on the forward path, not gated by the per-run flag). Delegate to
   `/harmony-plugin:harmony-stale-patch <ticket>` (it drafts the `stale-patch-review` brief), then surface
   it and pause (*§4. Surface the brief + pause*) — exactly as `harmony-next` does. The loop does not
   advance a Stale ticket past the patch decision, even unattended.

4. **If `workflow_state === 'Captured'` → auto-advance `proposing` (plumbing, NOT a pause), then loop
   again.** A freshly-created ticket lands in `Captured` (the post-B-474 inbox state). `proposing`
   (Captured→Proposed) is a **brief-less AGENT/SYSTEM transition** with no human decision attached — and in the
   conduct loop, *choosing to conduct this ticket IS the promote decision* (the human named it; they've
   already decided it's worth pursuing). So the conduct loop advances it itself, with **no brief and no
   pause**: `mcp__harmony__advance_workflow({ task_id, activity: 'proposing' })` (Captured→Proposed). Then go
   back to step 1 (re-read) — the ticket is now `Proposed` and the next iteration runs the clarify gate.
   **Do NOT** try to file a `clarifying` brief from `Captured` — the transition table only allows
   `('Captured','proposing','Proposed')` then `('Proposed','clarifying','Clarified')`, so `compose_brief` with
   `pending_activity: 'clarifying'` would hard-error from `Captured`. (This is the one self-advance the
   conduct loop makes regardless of mode; it advances no *human* decision — contrast `harmony-next`, which
   **surfaces** proposing as a human triage decision because it pulls un-triaged queue items, see
   harmony-next's routing.)

4a. **Deliver the run's operator note as a scoped ticket comment (B-743), once per (conduction_id,
   workflow_state) pair.** Runs on EVERY iteration (idempotent — a matching delivery marker makes a repeat
   hit of this step for the same pair a no-op) and AFTER step 4's Captured→Proposed auto-advance, so a note
   attached to a freshly-`Captured` ticket posts at `Proposed`, never at `Captured` itself — step 4 loops
   back to step 1 before this step is ever reached, so by the time it runs `workflow_state` already reflects
   the post-advance value. Advances no state, composes no brief, needs no pause — plumbing, like 1b/1c.

   Use `environment.conduction_id` / `environment.operator_note` from THIS iteration's step 1b
   `get_project` call (no new call needed — 1b already re-captured both at this gate's boundary, B-892).

   - **Nothing to deliver:** `conduction_id` is `null` (a manual/no-conduction invocation has nothing to
     scope a marker to) OR `operator_note` is `null`/empty → skip, proceed to step 5.
   - **Something to deliver:** `mcp__harmony__list_comments({ task_id })` and search for the EXACT marker
     line (never fuzzy-match the rendered note prose — same discipline as the `AC-FILING-PASS` marker in
     the loop's step 1b, the leg-start consume, above):

     ```
     OPERATOR-NOTE-DELIVERED conduction_id=<conduction_id> workflow_state=<current workflow_state>
     ```

     - **Marker found** → already delivered for this exact (conduction_id, workflow_state) pair. Skip,
       proceed to step 5.
     - **No marker found** → `mcp__harmony__add_comment({ task_id, content })`, ONE comment carrying both the
       human-facing note and the marker (no separate write — "note posted" and "marker exists" are the SAME
       fact, never two facts that can desync):

       ```
       Operator note for conduction <conduction_id> (posted at workflow_state=<current workflow_state>):

       <operator_note, verbatim>

       OPERATOR-NOTE-DELIVERED conduction_id=<conduction_id> workflow_state=<current workflow_state>
       ```

   **Redelivery is safe by construction, never by luck.** A leg that exits before this step ever runs
   (crashes, or pauses at an earlier step) leaves NO marker — the next leg's pass through step 4a finds none
   and delivers exactly once. A leg that reaches this step, posts the comment, then dies before step 5/6
   never re-delivers on a later leg either, because the marker was written in that SAME `add_comment` call.

   **The two-part scope check, generalized — read by ANY gate skill that treats a ticket comment as a LIVE
   instruction, not just this delivery.** A comment scoped to one (conduction_id, workflow_state) pair is
   live ONLY when BOTH halves match the run currently reading it: the comment's conduction id equals THIS
   run's `environment.conduction_id`, AND the ticket's CURRENT `workflow_state` still equals the state named
   in the comment. Checking only one half is unsafe — conduction id alone would misread a note posted at an
   EARLIER `workflow_state` in the same multi-leg run as still-current guidance after the ticket has moved
   on; `workflow_state` alone would misread a PRIOR run's (or a re-conducted ticket's) note left at the same
   state as this run's own instruction. Both halves must hold before a comment is live.

5. **If `workflow_state === 'Decomposed'`, branch split-umbrella vs no-split BEFORE routing to design.**
   `mcp__harmony__list_subtasks({ task_id })` (direct children). **≥1 non-archived child ⇒ split umbrella;
   zero ⇒ no-split.** This is the durable fact the B-471 roll-up itself keys on (children-exist), so it is
   the detection signal — not a re-read of the decompose decision's split/no-split outcome.
   - **No-split** (the parent kept the work) → fall through to step 6 and route to `harmony-design-decide`
     as today. The no-split path is **behaviourally unchanged**.
   - **Split umbrella** (decompose created children; the work — design + build — lives in the children) →
     do **NOT** run `harmony-design-decide` on the umbrella. Render the **umbrella report** — list each
     child's visual ID + title + `workflow_state` — and **end the run on the parent** (*report-and-stop*,
     see *§5. Terminal conditions*). The parent completes on its own via the **B-471 umbrella-auto-verify
     roll-up**: once all children reach Verified, the DB trigger forward-advances the parent
     Decomposed→Deployed, and finish-work's no-PR verify path (the `umbrella-auto-verify` null-brief
     handling, §4) carries Deployed→Verified with a human ack. Tell the human to **conduct the children** to
     drive it. This branch **advances no state and files no brief** — it is a brief-less, resumable
     end-of-run; it is **never auto-advanced** and **dial-independent** (there is no decision to delegate, so
     no mode / flag / floor applies). *(Forward-compatible seam: a later phase — B-508 — may replace
     report-and-stop with a hand-off that conducts the children; v1 stops and reports.)*

5a. **No-code recognition and send-back (B-927).** Before routing a Designed ticket to plan,
   follow `harmony-shared/gate-routing.md` → **Recognize a no-code design outcome**. Check any
   persisted human implementation obligation first; its send-back procedure removes the marker
   and resumes ordinary routing without re-stamping. Eligible unmarked no-code scope routes to
   the design skill's fresh completing brief, not an implementation plan. Re-read the deliverable
   after stamping before the delegation test: the completing brief is always human-required.
   Final-track recognition is owned by design-decide under that same shared procedure.

6. **Otherwise, determine the next forward activity and RUN it** by delegating to the owning gate skill
   (state→activity map below). The gate skill queries knowledge, drafts the decision, and `compose_brief`s
   — setting `awaiting_human_input`. **The SAME turn MUST then continue, without ending, into step 1's
   re-read of the ticket the `compose_brief` just updated, then step 2's delegation-test evaluation of
   THAT SAME brief.** This continuation is NOT optional and NOT merely descriptive of what typically
   happens next — it is a MUST: the turn must never end in the gap between a gate skill's `compose_brief`
   and the delegation test's evaluation of the brief it just composed. This applies identically on a
   conduction's very first leg (fresh `Proposed`/`Captured` state, nothing pending to consume) as on any
   later leg — there is no "compose the brief and stop" exit here. The ONLY places the turn may end after
   this step's `compose_brief` are: (a) step 2's evaluation lands the gate on a genuine controlled pause
   (§4 — the ball is legitimately in the human's court), or (b) under `--one-shot`, §4c's step-0 guard
   fires at that same pause. Ending the turn anywhere else between `compose_brief` and the delegation
   test's evaluation is the bug this rule closes. *(Side-effecting note: the gate skills' accept paths
   carry the side effects — `harmony-decompose` creates children on accept, `finish-work` does the
   merge/deploy on accept. In a controlled run those happen at the human's accept; in a delegated run the
   conduct loop synthesizes the accept and the gate skill performs the same side effects — see §4b.)*
   A recompose of that brief passes `revising_brief_id`; if it is refused because the brief is no longer
   active, return to step 1 and never start a new brief for the gate (brief-authoring.md §Stating the
   cause of a redraft, B-1411).

### The delegation test — is THIS gate auto-advanced for this run?

Map the just-read `workflow_state` to its **phase** (clarify/decompose/design/plan/build/release/verify;
use the phase map in *The progress overview*). Apply these checks **in order** — the FIRST that forces a
pause wins; only if none force a pause does the gate auto-advance. Step 2a does not itself force a pause —
it marks the gate **OVERRIDE-ELIGIBLE**, which changes how steps 3–5 apply to it (see step 2a below):

1. **Cautious kill-switch (dial, §1b).** If the dial overrode the mode to `controlled`, every gate is
   controlled — pause. (Already handled at §1b; the effective `mode` is `controlled` here, and `overrideGates`
   was already reset to empty — so step 2a below is a no-op for the rest of this run.)
2. **Hard floor (release/verify, contract 3).** If the gate's phase is **release** or **verify**, it is
   NEVER auto-advanced, in any mode — surface and pause (§4). **Decision-only extension (B-681):** the
   **deliverable gate of a marked ticket** (clarify for `capture-only`; the LAST
   design sub-track for `decision-only`, including legacy bare labels) is that ticket's release+verify **collapsed into one** — its
   accept completes the ticket to Verified via the fast-forward — so it inherits this same hard floor:
   NEVER auto-advanced, in any mode. (The label is read from the gate skill's own full `get_task`; see
   `skills/harmony-shared/gate-routing.md` §The decision-only fast-forward.)
2a. **Per-gate override (`auto_approve_gates`, B-773 — NEW).** If the gate's phase is a member of
   `overrideGates` (§1b) — and it already survived step 2 (release/verify are structurally excluded from
   `overrideGates` by `AutoApproveGateSchema`, so they can never reach here) — mark the gate
   **OVERRIDE-ELIGIBLE**. An override-eligible gate **BYPASSES step 4** (the `--escalate` judgment) **and
   step 5** (the mode table) **entirely**: it auto-advances via **§4b** regardless of the active mode,
   **including plain `controlled`** — this is the load-bearing behavior the override exists for: an
   operator-selected gate auto-advances even when the ambient mode would otherwise pause it. It still
   passes through step 3 (the risk-class floor) — but **ALWAYS** in the `--unattended`-shaped (non-pausing,
   record-and-carry-to-the-release-brief) form, **NEVER** the `--escalate`-shaped pause, regardless of which
   mode is actually running (see step 3's own override-eligible bullet below). A gate whose phase is **NOT**
   a member of `overrideGates` falls through **UNCHANGED** to steps 3–5 exactly as today — the override is
   strictly additive: it can grant an auto-advance a mode wouldn't otherwise, but it never removes one a
   mode already grants, and it never touches a gate it doesn't name.
3. **Risk-class FLOOR (contract 3a — NON-DISCRETIONARY in `--escalate`, RELEASE-BRIEF SIGNAL otherwise — B-516).**
   Read `risk_classes` from the `get_task` of step-1 (the conduct loop already re-read the ticket). If it is
   **non-empty**:
   - **In `mode = escalate`:** the gate is **floored** — surface and pause (§4), regardless of the dial level
     and regardless of any `--escalate` judgment (step 4) that the gate is routine. ANNOUNCE which class(es)
     tripped it (§4 includes the wording). The floor sits ABOVE the `--escalate` judgment (step 4) and the
     mode table (step 5), and BELOW the hard floor.
   - **In `mode = unattended` or `partial` (auto-advanced prefix):** the gate is **NOT** floored — it
     auto-advances per the mode table (step 5). **No exceptions — not even `irreversible-destructive`.**
     Instead, **record the tripped classes** (merge them into the run's accumulated risk set) so §4's
     release-brief signal surfaces them at the hard floor. *Rationale (B-516):* nothing executes irreversibly
     before release; the hard floor already floors irreversibility for a human, so a mid-run pause here adds
     no safety and would override the human's explicit `--unattended` control choice.
   - **Override-eligible (step 2a marked it) — regardless of the ACTUAL mode (B-773):** the gate is **NOT**
     floored — it takes the SAME non-pausing, record-and-carry-to-the-release-brief branch the
     `--unattended`/`partial` bullet above uses, even when the run's actual mode is `escalate` (which would
     otherwise floor-pause it) or plain `controlled` (which has no floor branch of its own at all). This is
     what makes an override-selected gate's risk-class handling match its auto-advance: the operator's
     explicit per-gate choice, not the ambient mode, decided this gate skips the pause, so its floor branch
     must not silently reintroduce one via the mode's own shape.

   It is still additive — it never grants an auto-advance the mode wouldn't, and it never removes the hard
   floor's pause; B-516 only narrows *which mode* it pauses, and B-773's override bullet only narrows it
   further for the gates the operator explicitly named.
4. **`--escalate` judgment (only in `mode = escalate`, B-493).** If the effective mode is `escalate` and the
   gate survived steps 1–3 (not floored), form the qualitative *"is this gate genuinely worth a human
   opinion?"* judgment over the gate's drafted brief (see *The escalate judgment* below). **Worth it →
   surface and pause (§4)** (revert this gate to controlled for the run). **Not worth it → auto-advance**
   (fall through to step 5's decide-and-record). In any other mode this step is skipped. **An
   OVERRIDE-ELIGIBLE gate (step 2a) skips this judgment entirely** — it never reaches step 4, in any mode,
   including `escalate`.
5. **Mode-delegation branch.** Given the effective `mode`, the gate auto-advances iff:

| effective `mode` | a gate auto-advances iff … |
|---|---|
| `controlled` | never — every gate is controlled (pause) |
| `partial` (`pauseAt = G`) | the gate's phase is **strictly before** `G` in lifecycle order — AND the phase is not release/verify (survived step 2). A risk-class hit does **not** pause it (step 3 records it for the release brief instead) |
| `unattended` | the gate's phase is a forward gate (clarify/decompose/design/plan/build) — i.e. **not** release/verify (survived step 2). A risk-class hit does **not** pause it (step 3 records it for the release brief instead) |
| `escalate` | the gate's phase is a forward gate — AND it survived steps 3–4 (NOT risk-class-floored AND judged routine in step 4) |

**An OVERRIDE-ELIGIBLE gate (step 2a) skips this table entirely** — regardless of `mode` (even plain
`controlled`, where every row above says "pause"), it already auto-advances via §4b once it clears step 3.

**The hard floor wins over everything:** release and verify are NEVER auto-advanced, in any mode (step 2).
The **risk-class floor pauses a delegated gate ONLY in `--escalate`, and never for an override-eligible
gate** (step 3) — there it beats the mode table and the escalate judgment; in `--unattended`/`--pause-at`/an
override-eligible gate it does not pause but is carried to the release brief. `stale` is likewise never
auto-advanced (loop step 3), and a `Captured` ticket always self-advances `proposing` as plumbing (loop step
4), not via this test.

A **remark-derived instruction** (§4c's accept-with-remark adjunct case, B-503) goes through this SAME
delegation test, with the **floor-veto helper** (`src/tools/floor-veto.ts`) as the mechanical backstop — a
remark can never pre-accept release, verify, a stale-patch review, or a decision-only deliverable gate.

Lifecycle order for "strictly before": `clarify < decompose < design < plan < build < release < verify`.

### The escalate judgment — is THIS gate genuinely worth a human opinion?

Only runs in `mode = escalate`, and only for a gate that already passed the hard floor (step 2) **and** the
risk-class floor (step 3). It is a **qualitative** call over the gate skill's drafted brief — there is **no
numeric threshold and no score**. Read the active brief (its `doc` + rendered `content`) and ask whether a
human would meaningfully change the outcome. Lean toward surfacing when one or more of these hold; lean
toward auto-advancing (decide-and-record) when none do:

- **Low-confidence recommendation** — the brief hedges, or `doc.recommend` is weakly held / presented as a
  coin-flip.
- **Surfaced knowledge gaps** — the gate skill flagged a load-bearing gap (research-first brief, an
  unresolved open question, an Asserted-not-Accepted dependency it leaned on).
- **Closely-matched alternatives** — `doc.alternatives` are near-ties; the choice is genuinely contestable
  rather than obvious.
- **Novel / precedent-setting decision** — it sets a pattern future tickets will inherit, or there is no
  prior Accepted decision to anchor on.
- **Stale underlying knowledge** — the decision rests on knowledge that looks out-of-date or recently
  churned.
- **Broad blast radius** — the decision reaches well beyond this ticket (many consumers, cross-cutting
  surface) even if it did not trip the deterministic shared-core risk class.

If you surface, say *why* (which signal fired), so the human can calibrate. If you auto-advance, the
decide-and-record path is the **same** owning-gate-skill accept the floor-clean `--unattended` path uses
(§4b) — no new write path, identical Accepted knowledge (parity, AC7). The risk-class floor still sits
under this judgment: a gate judged routine here is **still** surfaced if step 3 floored it.

### 4b. Auto-advance a delegated gate — synthesize the human's accept

When the delegation test selects a gate to **auto-advance** (it survived the hard floor; in `--escalate` it
was not risk-class-floored and was judged routine; in `--unattended`/`--pause-at` it auto-advances even with
a non-empty `risk_classes`, whose classes are recorded for the release brief — B-516), the conduct loop
**synthesizes the human's "accept"** for that brief and routes it to the owning gate skill's accept path —
the *same routing* the controlled flow uses when the human types "accept" in-session (§controlled pause's
"If the human answers in this same session"). It is the SAME write in every delegating mode (`--pause-at`,
`--unattended`, `--escalate`'s decide-and-record) — `--escalate` does **not** introduce a new accept path; it
only adds a *pause* decision in front of this one. It does **not** invent a new write path:

- **Pure gate** — plan (`plan-draft`): the accept is the gate skill's
  `resolve_brief({ command: 'accept', provenance: 'agent-synthesized:<mode>', … })`. Routing to the
  owning gate skill's accept path (NOT a raw conduct loop `resolve_brief`) ensures the gate skill records its
  Accepted knowledge decision and runs its own completion logic.
- **Side-effecting DESIGN** (`*-design-decision` per sub-track, B-747): design is **NOT** a pure gate. The
  product sub-track's accept **writes acceptance criteria** — it files the clarification's proposed
  happy-path set when no filing-pass record exists (the B-744 self-heal) and lands its own refine/extend
  edits via `manage_acceptance_criteria`. Synthesize the accept by routing to
  **`/harmony-plugin:harmony-design-decide`'s accept path**, exactly as clarify and decompose are routed.
  A raw `resolve_brief` here advances the sub-track and silently drops those criteria — which is the
  B-747 defect itself: B-648 made this accept side-effecting but left it listed as pure.
- **Side-effecting CLARIFY** (`brief-review`, B-648): clarify's accept **files the happy-path ACs**
  (`manage_acceptance_criteria`, idempotent) **before** `resolve_brief`. Synthesize the accept by routing
  to `harmony-clarify`'s accept path exactly as decompose routes through `harmony-decompose`'s, so the ACs
  land on the ticket as part of the accept.
- **Side-effecting DECOMPOSE** (`decomposition-proposal`): the accept is `harmony-decompose`'s
  **child-creating accept path**, NOT a bare `resolve_brief` — children must be created first (the gate
  skill owns that). Synthesize the accept by routing to `harmony-decompose`'s accept (the same path a human
  "accept" takes), so the children are created and the parent advances.
- **release / verify**: **NEVER** auto-resolved. (Unreachable here — the delegation test excludes them; the
  hard floor is the backstop.) A gate with non-empty `risk_classes` **does** reach §4b in
  `--unattended`/`--pause-at` (it auto-advances — its classes are recorded for the release-brief signal, §4);
  only in `--escalate` does the risk-class floor (delegation test step 3) send it to §4 first instead.

**The synthesized accept declares itself (B-734) — NON-OPTIONAL.** Every `resolve_brief` performed in a
synthesized accept carries **`provenance: 'agent-synthesized:<mode>'`**, where `<mode>` is this run's
effective mode — `unattended`, `escalate`, or `pause-at` (the flag name for `mode = partial`) — **or
`override` (B-773)**, see the next paragraph for when. **Never `human-in-session`.** The conduct loop
synthesizes the accept through the human's *own* accept path using the founder's token, so an undeclared
auto-advance would be recorded as a decision the founder personally made — and a consumer reading that trail
would attribute an agent's call to a human. Pass the provenance through whichever gate skill you route to;
its accept path takes it in place of the `human-in-session` it declares when the human decides. See
`skills/harmony-shared/gate-routing.md` §Resolution provenance.

**`<mode>` is `override` when step 2a — not the ambient mode — is what made this gate eligible (B-773).**
When the just-advanced gate's phase is a member of `overrideGates` (§1b / step 2a marked it
OVERRIDE-ELIGIBLE), the provenance declared here is **`agent-synthesized:override`**, never the ambient
mode's own name — even when the ambient mode is `unattended`/`escalate`/`pause-at` (where the mode table
would ALSO have auto-advanced this particular gate) and even when it is plain `controlled` (where nothing
else would have). This keeps the audit trail honest: `override` names the mechanism that actually decided
this gate skips the pause — the operator's explicit per-gate selection, not the run's ambient mode — per
`skills/harmony-shared/gate-routing.md` §Resolution provenance's fourth `<mode>` value. A gate that
auto-advanced via the ordinary mode table (never touched by `overrideGates`) keeps declaring its ambient
mode exactly as before — `override` is reserved for the gates step 2a actually decided.

**Post the `OVERRIDE-GATE-EXECUTED` marker for an override-provenance auto-advance (B-773).** Immediately
after the synthesized accept above lands (same step, before resuming the loop below), when the provenance
just declared was `agent-synthesized:override`, ALSO post a ticket comment carrying a one-line human-readable
summary of the gate's concrete executed payload plus the machine-parseable marker — the SAME
one-comment-carries-both-facts convention step 4a's `OPERATOR-NOTE-DELIVERED` and the loop's `AC-FILING-PASS`
marker use (never a separate write that could desync from the comment):

```
Override-selected gate <gate> auto-advanced (conduction <conduction_id-or-"none">): <one-line payload summary>

OVERRIDE-GATE-EXECUTED gate=<gate> conduction_id=<conduction_id-or-"none">
```

The one-line payload summary is gate-specific, drawn from what THIS accept just did (never a re-read):

- **clarify** — the count of acceptance criteria filed, e.g. *"3 ACs filed"*.
- **decompose** — the children created, e.g. *"created 4 children"*, or *"no-split (work kept on the
  parent)"*.
- **design** — the decision type + title, e.g. *"product decision — 'Use a single settings modal'"*.
- **plan** — the checklist step count, e.g. *"12-step build checklist"*.
- **build** — the branch + PR, e.g. *"branch `feat/B-773-…`, PR #186"*.

Use `environment.conduction_id` (§1b) — write the literal string `none` when it is `null` (an ad hoc
interactive run with no conduction row; the marker's `conduction_id=` value must still be present and
grep-able, never an empty field). This comment is unconditional for every override-provenance auto-advance
— unlike step 4a's once-per-`(conduction_id, workflow_state)` note delivery, there is no dedup check here:
each gate a run auto-advances via the override fires its own marker exactly once, because §4b runs once per
auto-advance and the loop never revisits a gate it has already advanced past. `finish-work`'s O1
release-brief compose (`skills/finish-work/SKILL.md`, "Risk-class signal on the release brief (B-516)")
reads these markers back at the hard floor — see that section for how they surface to the human.

**Parity invariant (AC5):** an auto-advanced gate records the **SAME Accepted knowledge** a controlled run
would. Auto-advance only skips the human *pause* — it does not skip the *decision record*. Because the
conduct loop reuses the owning gate skill's accept path (the human's exact routing), the Accepted knowledge
entry, state transition, and side effects are identical to a human-accepted controlled run. If a gate skill
would NOT record a decision on a plain human accept, neither does its auto-advance — the contract is
"identical to a human accept, minus the pause", nothing more. Parity is over **what was decided**, never
over **who decided it**: the provenance above records that difference honestly, and it is the one field an
auto-advance deliberately does not match to a controlled run.

After the synthesized accept, briefly note it for the human's audit trail, e.g.: *"Auto-advanced the
**<gate>** gate (accepted on your behalf per `--unattended`); recorded its decision. Continuing…"* Then
**resume the loop at step 1** (re-read the ticket; the gate skill has advanced the state). Do not pause.

**Build evidence lands as part of the build/release/verify accept side-effects (B-560).** Just as a gate
skill's accept records its Accepted knowledge, the build/release/verify gates LAND build evidence on the
ticket as part of their accept: `start-work` records test cases + checks the satisfied ACs at build,
`finish-work` comments the PR→merge→deploy trail at release and the verify result at verify, and the verify
brief ALWAYS carries a mechanical evidence-status line from `get_build_evidence_status` (like the §4
release-brief risk signal). This holds identically whether the gate was controlled or auto-advanced — see
those gate skills and `skills/harmony-shared/gate-routing.md`. (A split-umbrella roll-up is exempt: its
evidence is carried by its children.)

**Out-of-scope items surfaced during the run are NOT auto-minted — and NOT left as notes (B-585, B-641).** A
conduct run surfaces adjacent bugs, refactors, nice-to-haves and review nits that aren't in the ticket's
accepted scope. Do **NOT** reflexively mint a standalone ticket for each — that is the largest source of board
bloat. Force a disposition per `skills/harmony-shared/disposition-discipline.md`: fix-first if
trivial/in-scope/same-PR, else accumulate the item in the per-parent "Follow-ups rollup" (a **within-run
buffer**, tagged `do-now`/`defer-with-trigger`/`drop`), with first line exactly
`Follow-ups rollup v1 id=<key>`. At the **release** gate (alongside the B-560 evidence
comments above) the main session **DRAINS** the buffer by appending a separate comment whose first line
is exactly `Follow-ups rollup drained v1 id=<key>` (the same key): every item resolves to exactly one of
four terminal outcomes — **fix-inline / fold-into-existing** (an AC / scope-item or `subsume_task`, **not a bare comment**)
**/ drop-with-reason / file-a-ticket** — nothing persists as a note; a `defer-with-trigger` becomes a fold or a
**low-priority backlog ticket with the trigger in its body**. Run **triage-and-consolidate** for fold-vs-file
(`find_related_tickets` → prefer **fold** (`subsume_task` into an existing/umbrella ticket) or **dedupe**,
minting only when genuinely novel), and **surface the drained buffer on the release brief** so the human can
**veto a drop or upgrade a fold to a file before verify** (drain → surface → verify).

**Cross-ticket completion audit at the release gate (B-643).** The same release drain also asks: *did this run's work complete another **open** ticket?* If so, the covering run reconciles it rather than leaving it open and stale — **subsume-if-complete / annotate-if-unsure** — surfaced on the release brief for the human to confirm at the hard-floor. This is the covering-run half of a write-then-honor loop whose other half lives in the clarify/design gates; the whole mechanism (including the `search_tasks` Verified-sibling check that bridges `find_related`'s Verified exclusion) is documented in `skills/harmony-shared/ticket-disposition.md` → **"Reconciling a ticket another run already finished."**

**Retiring a ticket at a disposal point — one convention (B-604).** When the run retires a ticket (as opposed
to dispositioning a surfaced *item*, above), the end-state is keyed on **does the work continue?** — see
`skills/harmony-shared/ticket-disposition.md`. In short: a **fold/dedup** → **Subsume** (`subsume_task`; keep
its `workflow_state`, never additionally Cancel); an **"obsolete, don't proceed" drop** → **cancel+archive**
(`advance_workflow` `cancelling` → `add_comment` with the reason → `update_task archived:true`, in that order —
never archive-only, never cancel-only); a **defer** stays **Parked** (a park is NOT a disposal). This is the
adjacent axis to the item-disposition discipline above.

### The state → activity map (the §6.1 forward path)

Branch on `workflow_state` to pick the next gate. **The canonical gate→owning-skill routing — which skill
owns each gate, whether accept is pure or side-effecting, and where the hard floor sits — lives in
`skills/harmony-shared/gate-routing.md`. Consult it; do not restate it here.** The conduct loop reads that
table keyed by `workflow_state` (walking forward one state at a time); `harmony-next` reads the same table
keyed by `awaiting_human_reason` (resolving an existing brief). The forward path it walks: `Proposed` →
`Clarified` → `Decomposed` → `Designed` → `Planned` → `Built` → `Deployed` → `Verified`.

**The fast-track branch (B-1073) — skips straight to build, never a second routing table.** A
human-invoked `harmony conduct <ticket> --fast-track` run sets `run_config.fast_track`; when the
ticket sits at `Captured`/`Proposed`, the leg that fires resolves its gate via
`src/daemon/leg-gate.ts`'s `resolveLegGate` instead of this file's own `resolveGatePhase` reads —
and `resolveLegGate` routes straight to the **build** gate, skipping decompose/design/plan's
discovery legs for a ticket already understood well enough to fast-track. This changes ONLY which
gate the conductor fires a leg FOR; it does not change the hard floor or the delegation test: release
and verify are still always-human (§The contract this skill obeys), and the one gate a fast-track
leg does run (build) still passes through the SAME per-gate delegation test (§The delegation test)
as any other run — a fast-track run is not a second, looser conduct mode, only a shorter approach to
the same gates.

**That one build leg routes to `skills/harmony-fasttrack/SKILL.md`'s Check → Plan-lite → Build
sequence, run inline by this SAME session** — detected there via the same signal this file's leg
already carries, `environment.conduction_id !== null && environment.fast_track === true`
(`get_project`'s `environment` block). `harmony-fasttrack/SKILL.md`'s own conductor branch (its Plan-lite
and Build phases) is what governs how that leg ENDS: landing clarify→build via the `record` tool's
`to_gate: 'build'` argument, then composing the ordinary release brief directly, in the same leg —
**never** the interactive "stop after PR-open" behavior, which applies only to a standalone,
human-invoked fast-track session with no conduction row around it. This is a pointer, not a
restatement — see that file for the actual mechanics, the same discipline this paragraph already
follows for `checkPrePrOpenEligibility` below.

**The post-merge recording is filed by the CONDUCTOR, with no worker leg (B-1073).** After the human
accepts a fast-track conduction's release brief, `scheduler.ts`'s `handleHeldConduction` files the
`recorded_walk_requests` row itself (`src/daemon/fasttrack-release-recording.ts`) — fail-closed on a
positively evidenced accept and a MERGED PR — and the in-process drain lands deploy + the verify
brief; no leg fires. Anything unconfirmable falls through to the ordinary leg (finish-work). Pointer:
`harmony-fasttrack/SKILL.md` Build phase and `docs/recorded-walk-contract.md` §1.

**Resume rule (one sentence, mechanics in `harmony-fasttrack`):** a re-launched conductor fast-track leg
whose ticket already carries an OPEN `build_pr` does not rebuild or open a second PR — it re-checks
that PR's real diff and goes straight to landing.

Two further non-discretionary checks bracket that one build leg. BEFORE it ever fires, the conductor's
own fire path (`scheduler.ts`'s `fireLaunch`) runs the five-item eligibility floor
(`evaluateFastTrackAdmission`, `src/daemon/leg-gate.ts`) against the ticket's title and the
deployment's declared repos; an inadmissible verdict parks the ticket (`advance_workflow 'parking'`
+ a comment) and never launches a worker. BEFORE that leg opens its PR, the build leg itself — driven
by `skills/start-work/SKILL.md`'s O3 (sub-step 2a) — calls **`checkPrePrOpenEligibility`**
(`src/tools/record-eligibility.ts`) against the real diff; `allowed: false` there means no PR opens,
same escalation-to-`harmony conduct` posture as every other eligibility refusal in this ticket.

What is **conduct-specific** (NOT in the shared table — this is the conduct loop's *handling*, not the routing
facts; this is the deliberate other half of B-490's "same routing, opposite handling"):

| `workflow_state` | Conduct loop's handling |
|---|---|
| Captured | auto-advance `proposing` (Captured→Proposed) as **plumbing, not a pause** — see loop step 4 (the OPPOSITE of `harmony-next`, which surfaces proposing as a triage decision) |
| Decomposed **(split umbrella)** | **report-and-stop** — the children carry design/build; the B-471 roll-up completes the parent (loop step 5). NOT a forward gate |
| Decomposed **(no-split)** | run the **design** gate (owning skill per `gate-routing.md`); serialized per sub-track (see below) |
| Built / Deployed | the **release** / **verify** gates — **HARD FLOOR, always human** (gate-routing.md marks these); never auto-advanced |
| Verified / Parked / Cancelled | TERMINAL — loop ends |

**Revived from Parked into a build-state ticket — verify the PR/branch is still live before trusting it
(B-964).** A Parked ticket can now be revived by an explicit human-authorized `unpark: true` call to
`create_conduction` (or `harmony conduct <ticket> --unpark`) — never by the conduct loop itself (AC5; nothing
here infers a revive from a detected condition). When the loop picks up a ticket that was **just revived**
this way and its re-read `workflow_state` lands at **`Built` or `Deployed`** (i.e. it carries a live
`field_values.build_pr` from before the park), do **NOT** trust that PR/branch is still mergeable just
because the ticket says so — a Parked ticket can sit for a long time, and the PR may have been closed,
superseded, or gone conflicted in the meantime. This is the SAME "verify the base before trusting it"
discipline the Plan/Build gate bullets above already apply to code and assumptions (B-585); this is its
PR-liveness counterpart, extended to a *resumed* run (the B-703 pattern):

1. Read `field_values.build_pr`'s PR number off the ticket (`get_task`).
2. Check it is still open and mergeable: `gh pr view <pr_number> --json state,mergeable` (or the
   equivalent API call).
3. **Still open and mergeable** → proceed to the release gate exactly as any other Built/Deployed ticket
   (§ the table above) — the revive is trustworthy, no special handling needed beyond this check.
4. **Closed, or `mergeable` reports a conflict** → do **not** resume into the stale Built/Deployed state.
   Back the ticket up via the SAME backflow `harmony-revise-scope`'s `--to build` case already uses for the
   release-gate merge-conflict reopen (B-762) — `reopenToGate(task_id, 'build')`
   (`skills/harmony-shared/gate-routing.md` §Reopen to a target gate), i.e.
   `advance_workflow({ activity: 'revising-building' })` (landing at `Planned`, applied twice from
   `Deployed`) — rather than trusting a closed/conflicted PR into the release gate. Report to the human why
   (the PR closed/conflicted while the ticket was Parked) before continuing the loop.

This check is **only** for a just-revived ticket arriving at Built/Deployed — it is not a re-check the loop
otherwise performs on every ordinary Built/Deployed pass (the release gate's own merge-conflict handling,
`finish-work/SKILL.md` O2, already covers that path).

**Decision-only tickets complete at their deliverable gate (B-681).** When the ticket carries the
`capture-only` or `decision-only` label, resolve the gate from `get_task.deliverable`: the clarify accept for capture-only or
the last design sub-track's accept for decision-only carries an explicit completion line and — on the
human's accept — the owning gate skill runs the trailing `advance_workflow('fast-forwarding')`
(Clarified→Verified / Designed→Verified). The conduct loop never routes such a ticket to plan/build/release;
the loop's next re-read finds it Verified (TERMINAL). That deliverable gate inherits the hard floor
(delegation test step 2) — never auto-advanced. Until the deliverable gate, the marker changes nothing.
The decided thing stays `realization='agreed'` (B-677 flips it when built); evidence is exempt
(`get_build_evidence_status.exempt_reason = 'decision-only'`).

**Designing is multi-sub-track and serialized** (and applies to a **no-split** parent only — loop step 5
routes a *split umbrella* to report-and-stop instead; you never design an umbrella, its children carry
design/build). `harmony-design-decide` runs ONE sub-track per
invocation and there is one active brief per task, so the design phase is several pause/resume cycles:
file product-design → (pause or auto-advance) → accept → loop re-reads (still Decomposed, no other
sub-track accepted yet) → file technical-design → … The ticket only advances Decomposed→Designed when the
**last required** sub-track is accepted (the gate skill owns that completion check via
`list_ticket_knowledge`). The conduct loop does not decide which sub-tracks are required — it re-invokes
`harmony-design-decide` and lets the gate skill propose/serialize them. **When the design phase is
delegated** (auto-advanced), each serialized sub-track brief is auto-accepted in turn via §4b until the gate
skill reports Designed; the per-sub-track serialization is unchanged, only the pause is skipped. If the
ticket is still Decomposed after a design sub-track was accepted, that is the normal "more sub-tracks to
go" case — keep looping.

**Designed → Planned → Built both delegate to `start-work`.** In Guided mode `start-work` drives
*planning* (Designed→Planned, files a `plan-draft` brief) and *building* (Planned→Built, builds in a
worktree then files `release-decision-pending`). Invoke it for both states; it branches internally on
`workflow_state` (its step O1). After the plan is accepted (ticket → Planned), the next loop iteration
re-invokes `start-work`, which proceeds to build.

- **Plan gate (B-585):** before accepting a plan that rests on a load-bearing integration / auth / cross-surface
  assumption, confirm it was **de-risked by running** — not just read through — per `harmony-design-decide` §5a.
- **Build gate (B-585):** a build scoped *relative to* "how it works today" (a fix/refinement, or a
  `CREATE OR REPLACE` of a redefined DB object) must **verify the base** against the current code before building,
  per `start-work` O3.

### The progress overview — an inline derived view, never session state

The human reading the loop sees the *current* gate at each pause, but needs an *overview*: where the baton
is in the whole run. **Render that overview inline, in the chat** — a small Markdown checklist printed in
your message. **Inline is the design, not a fallback** (F1). The overview is a read-only derived view of
the ticket row; it has no interactive/persistence semantics that would need a task-list tool, and the
conduct session does not reliably have `TodoWrite` available. So the spec is: print the checklist inline.
(`TodoWrite` is **not** an allowed tool of this skill and must not be relied on; if a future session has it
and you choose to mirror the checklist there, it must degrade **silently** to the inline render — inline is
authoritative and always rendered.)

**It MUST be a derived view reconstructed from the ticket row, NOT session-held state.** The loop's only
lifecycle memory is the ticket row (§"State-driven and resumable"); a session-held checklist would break
resumability and drift from the truth. So, on **every** iteration, **right after the `get_task` re-read in
step 1**, regenerate the checklist *from scratch* from the current `workflow_state` and print it inline.
Hold nothing between iterations. On a fresh re-run in a new session it must regenerate **identically** from
the ticket row — there is no carried lifecycle state to consult.

**The checklist is the fixed forward path**, one item per phase, in lifecycle order:

```
clarify → decompose → design → plan → build → release → verify
```

Derive each item's status purely from `workflow_state` — map the state to the phase it is *in*, then:

- phases **before** the current phase → `completed`
- the current phase → `in_progress`
- phases **after** → `pending`

Render it inline as a simple Markdown checklist, marking each item with its derived status, e.g.:

Name the ticket by its own visual id, never an assumed `B-` — see `skills/harmony-shared/brief-authoring.md` §Ticket identity. That applies to every status line and
checklist header below, not just this render.

```
Progress for <ticket> (state: Decomposed):
- [x] clarify        (completed)
- [x] decompose      (completed)
- [ ] design         (in_progress)  ← current gate
- [ ] plan           (pending)
- [ ] build          (pending)
- [ ] release        (pending)
- [ ] verify         (pending)
```

| `workflow_state` | Current phase (→ `in_progress`) |
|---|---|
| Captured / Proposed | clarify |
| Clarified | decompose |
| Decomposed | design |
| Designed | plan |
| Planned | build |
| Built | release |
| Deployed | verify |
| Verified | — all `completed` (terminal) |
| Parked / Cancelled | mark phases through the last-reached one `completed`, leave the rest `pending`; the run is terminal |

(`Captured` and `Proposed` both map to the `clarify` phase — a `Captured` ticket auto-advances `proposing` to
`Proposed` first, §"The loop" step 4, so the very next overview after the promote shows `clarify` as
`in_progress` exactly as it would from `Proposed`.) For **Verified**, mark every item `completed`. For
**Parked**/**Cancelled**, the run is terminal — the list shows progress frozen where it stopped (no
`in_progress` item). Keep it to this high-level phase map; per-design-sub-track granularity is **not**
required (if a `design` sub-track is mid-serialization you may note it in the design item's text, but only
if it stays a cheap, clean read of the ticket row).

**Umbrella-aware rendering (split umbrella at Decomposed).** The phase map above maps `Decomposed → design
in_progress` — correct for a **no-split** parent. For a **split umbrella** (Decomposed *with* children, loop
step 5), the parent does not carry design/plan/build at all — its children do. So render those three phases
as **"— carried by children"** and release/verify as **"via roll-up"** (the parent's only forward motion,
the B-471 auto-advance), and put the current marker on the **umbrella report-and-stop**, not on
"design in_progress". This stays a cheap derived read: it's keyed on the same `list_subtasks` children-check
step 5 already made.

**Decision-only rendering (B-681).** For a ticket carrying either valid deliverable marker, the phases past its
deliverable gate never run: render them as **"— skipped (decision-only fast-forward)"**. A capture-only
ticket skips decompose/design/plan/build/release/verify (its clarify accept completes it); a decision
ticket skips plan/build/release/verify (its last design sub-track's accept completes it). The deliverable
gate's item is the one to mark `in_progress`, annotated **"completes to Verified on accept"**. This stays a
cheap derived read: the resolved gate is already in full/meta `get_task.deliverable`.

**Annotate the delegation plan (informational).** When the effective mode is `partial`, `unattended`, or
`escalate`, you may annotate each phase item's text with whether it will be **auto-advanced** or **paused**
under the current mode (e.g. "design — auto-advance", "release — pause (you decide)"), derived from the
delegation test + the hard floor. For `escalate`, a forward gate is best annotated **"auto-advance unless I
judge it worth your opinion"** (the judgment is per-brief and not known until the gate drafts), and a phase
is annotated **"pause — risk-class floor"** if you already know it trips the floor. For
`unattended`/`partial`, a forward phase that trips the floor is annotated **"auto-advance — risk recorded for
the release brief"** (B-516: the floor does NOT pause here — it surfaces on the release brief). The floor and
the escalate judgment are both decided per-iteration from the just-read ticket (`risk_classes` + the drafted
brief), so the annotation is a forward-looking hint, not a guarantee. This is purely informational — it
never drives a decision and never substitutes for the controlled pause; it just makes the run's plan
legible. Derive it fresh from `mode` each iteration; do not store it.

This checklist is purely informational — it never drives a decision and never substitutes for the
brief-surface pause. It is regenerated, not mutated, so it can never disagree with the ticket row.

### 3. One step per iteration — auto-advance continues, a controlled gate pauses

**Same MUST-continue-same-turn rule as step 6 above — restated here, not a paraphrase that could drift out
of sync with it.** After delegating to a gate skill and it `compose_brief`s, the SAME turn MUST continue,
without ending, into step 1's re-read and step 2's delegation-test evaluation of that same brief; the turn
must never end in that gap. Only step 2's evaluation landing on a genuine controlled pause (§4), or —
under `--one-shot` — §4c's step-0 guard firing at that pause, may end the turn. Once step 1's re-read and
step 2's delegation test have run, the test decides:
- a **controlled** gate → the gate has composed a brief and set `awaiting_human_input`; the ball is now in
  the human's court → §4 (pause).
- a **delegated** gate → §4b (synthesize accept, continue looping).

The controlled flow's forward motion is gated on the human resolving each brief; that is contract item 1.
The delegated flow's forward motion is the conduct loop synthesizing the accept the human authorized via the
per-run flag (contract item 2) — never crossing the hard floor (contract item 3), pausing on a
risk-class-floored gate **in `--escalate`** (contract item 3a; in `--unattended`/`--pause-at` the floor is a
release-brief signal, not a pause — B-516), and in `--escalate` also pausing on any gate it judges worth a
human opinion.

### 4. Surface the brief + pause for the human's decision (controlled gate, or the hard floor)

This is the **controlled pause** — reached at every gate in controlled mode, at `pauseAt` and after in
partial mode, at any gate the `--escalate` judgment deems worth your opinion, **at any `--escalate` gate the
risk-class floor tripped (§3a)**, ALWAYS at release + verify (the hard floor) and at a `stale` patch in
every mode. (In `--unattended`/`--pause-at` a risk-class hit does **not** reach this pause — it is recorded
and surfaced on the **release brief** instead, §3a/B-516; see *The release-brief risk signal* below.)

**The seam rule — the pause happens ON the brief, never in the gap before it (B-870).** A gate's pause is
only ever taken on a **composed brief** or a **filed elicitation round**. The gap between the previous
gate's accept and this gate's `compose_brief` is a **seam, not a pause point** — there is nothing on the
board there, so a human who looks sees a ticket that simply stopped. Concretely: *"want me to draft the
plan?"*, *"shall I go ahead and compose the design brief?"*, *"ready for me to start on this?"* are **bugs,
not politeness**. The accept you already have IS the authorization for the next gate's draft. Draft it,
compose it, arm the watch, and pause on the decision the brief actually asks for. The only question worth
ending a turn on is one the brief itself poses.

**The same rule at the release and verify hard floor.** The floor guarantees a human decides — it does not
license a bare verb-wait. *"Let me know when you want me to merge"* / *"tell me when you've verified"* end
the turn with nothing on the board and no decision recorded. `finish-work` composes the
`release-decision-pending` / `verification-ack-pending` brief FIRST; the wait then happens **on that brief**,
exactly like every other gate. A hard floor is a pause on a composed brief, never an absence of one.


Surface the active brief so the human can decide:

- **At a `verify` hard-floor pause, route to `/harmony-plugin:finish-work`'s O3 *re-entry freshness check*
  BEFORE surfacing (B-703)** — it re-reads the ticket's acceptance criteria and re-composes the runbook in
  place if one was edited while the pause sat, so a criterion changed during the pause is reflected in what
  the human acks. Then surface the (possibly re-composed) brief below as normal.
- `mcp__harmony__get_brief({ task_id })` and display the rendered `content` blob **verbatim** in a fenced
  block (it is already BLUF-formatted and lint-clean — do not re-summarise it). Note `iteration` if > 1.
- **Null brief on a `verification-ack-pending` umbrella (B-471):** `get_brief` can be **null** when
  `awaiting_human_reason = 'verification-ack-pending'` and `awaiting_human_ref.kind ===
  'umbrella-auto-verify'` — the trigger-surfaced **PR-less umbrella** (a decomposed parent the DB trigger
  auto-advanced Decomposed→Deployed once all children reached Verified; it set the flag but composed no
  brief). Do **not** choke on the missing brief. The `verifying` gate already routes to
  `/harmony-plugin:finish-work <ticket>` (per the map), which composes the verification brief first and
  then surfaces it. Recognise the umbrella by the `umbrella-auto-verify` marker on `awaiting_human_ref`.

Then **STOP and tell the human the ball is in their court.** State plainly: which gate this is, the
one-line decision (`doc.decide`), and how to answer. For a hard-floor gate reached under a delegation flag,
say so explicitly —

> *"<ticket> is at the **release** gate (merge + deploy). This always requires a human even under
> `--unattended` — it's a one-way, irreversible decision. Awaiting your decision: <doc.decide>. Accept /
> defer / give feedback in the web UI, or here."*

For a gate the **risk-class floor** tripped **in `--escalate`** (§3a), say so explicitly and **name the
class(es)** that tripped it (from `risk_classes`) — in `--escalate` this is non-discretionary and
dial-independent, so the human knows it was not the conduct loop's discretion —

> *"<ticket> is at the **design** gate. Running `--escalate`, its subject touches **auth** (risk-class floor),
> so I'm surfacing it for you — in `--escalate`, risk-class hits always require a human regardless of dial or
> judgment. Awaiting your decision: <doc.decide>. Accept / defer / give feedback."*

(In `--unattended`/`--pause-at` the conduct loop does **not** pause here for a risk class — it auto-advances and
records the class for the release-brief signal below.)

For a gate the **`--escalate` judgment** flagged as worth your opinion, say which signal fired —

> *"<ticket> is at the **design** gate. Running `--escalate`, I judged this one worth your eyes: the
> recommendation is low-confidence and the two alternatives are near-ties. Awaiting your decision:
> <doc.decide>. Accept / defer / give feedback. I'll keep watching — resolve here in the terminal or from the browser (Accept / Reshape / Deny) and I'll continue automatically."*

For an ordinary controlled gate —

> *"<ticket> is at the **<gate>** gate, awaiting your decision: <doc.decide>. Accept / defer / give feedback
> in the web UI, or here. I'll keep watching — resolve here in the terminal or from the browser (Accept /
> Reshape / Deny) and I'll continue automatically."*

**The release-brief risk signal (B-516 — the `--unattended`/`--pause-at` floor outcome).** When the run
auto-advanced a forward gate whose `risk_classes` was non-empty (the floor did NOT pause it, §3a), the risk
is carried forward to the **release** gate rather than lost. At the **release** pause (always controlled — the
hard floor), `finish-work` composes the `release-decision-pending` brief and **computes a path-based risk
signal from the build's `changed_paths`** (`git diff --name-only origin/main...HEAD` over the PR, the high-precision
source — see finish-work O1) and adds it as an **attention line** on the brief, e.g.: *"⚠ Risk floor: this
change touches **auth + data-migration** — review accordingly."* Prefer the path-derived signal (precise)
over the accumulated prose set the conduct loop saw mid-run (the prose set may include down-weighted
false-positives; it is a fallback only if no diff is available). So even though the conduct loop did not pause
mid-run for the risk class, the human **still sees it at the release gate they always retained** — the floor's
safety value is delivered at the hard floor, not by interrupting the auto-advanced prefix.

**The conduct loop does not resolve a controlled brief on its own.** Accept/defer/edit/iterate/`discuss
<remark>` at a controlled gate is the human's decision, made through the existing surface (the web UI's
Accept/Defer, or the owning gate skill's accept/edit/iterate/discuss path — `harmony-clarify`/
`harmony-decompose`/`harmony-design-decide`/
`start-work`/`finish-work` each own their resolve, including the side effects: children-creation,
merge+deploy, prod-observation). At a controlled gate the conduct loop *never* synthesizes the resolution —
doing so would be the system making the human's decision, which is exactly what the controlled route exists
to prevent. (The *delegated* path in §4b is different: there the human has explicitly authorized the
accept for this run via the flag, and the conduct loop synthesizes exactly that accept — never a defer, never
an edit, only the accept the flag authorized, and never past the floor.) On **`discuss <remark>`** (B-461)
the conduct loop delegates to the OWNING gate skill for the brief's `awaiting_human_reason` to open a
discussion exchange on the active brief per `skills/harmony-shared/elicitation-engine.md` §The discuss
trigger (the remark seeds round 1). While a discussion is open, **brief resolution is suspended** — do not
route an accept/defer to the brief; offer **force-quit** or **cancel** instead. When the exchange concludes,
the gate skill re-composes the brief once — with `revision_cause: { source: 'after-discussion', … }` and no
`iterate_feedback` (§Stating the cause of a redraft, B-1017) — and the pause resumes on the updated brief.

**If the human answers in this same session** (e.g. "accept", "looks good", or substantive feedback),
hand the resolution to the owning gate skill for that `awaiting_human_reason` (the gate skill performs the
accept/defer/edit and any side effects — same routing as `harmony-next`'s table). Once it reports the new
state, **resume the loop at step 2** (re-read the ticket, run the next gate). After a
risk-class-floored or escalate-surfaced pause is resolved, re-running with the same flag continues
auto-advancing the *rest* of the run — the floor/judgment is re-evaluated fresh per gate from the ticket
row, so it neither sticks nor leaks to the next gate.

**If the human asks to `revise-scope` / "back up" at this pause (B-519).** Alongside accept / edit / iterate /
defer, the human may decide the *upstream* spec was scoped too narrowly and the honest move is to back the run
up to an earlier discovery gate (clarify/decompose/design) and re-run it against the real scope — rather than
resolve the current gate. On that verb, **delegate to `/harmony-plugin:harmony-revise-scope <ticket>`** (pass
`--to <gate>` if the human named a target). That skill drafts the reconciliation (target gate + broadened
scope + supersede-list vs keep-list) and files a `revise-scope-review` brief; **the human accepts or rejects
there** — only a human accept executes the back-up (it reverts state via a `revising-*` back-edge; the
conduct loop never reverts state itself). After delegating, **resume the loop at step 1** (re-read): on accept
the ticket is now at the target discovery milestone and the loop drives it forward from there; on reject the
run is untouched and still paused at this gate. **`--to build` is also a valid revise-scope target (B-762)**
— a release-gate merge conflict reopening the build gate; the same delegation covers it transitively, no new
mechanism needed here.

**The human may answer in the BROWSER — and the conduct loop watches for it automatically (B-485 + B-500, §4c).**
After surfacing the brief, **do not ask** whether to watch and **do not require a re-run** — auto-watch is the
**default** (B-500: *don't ask, don't make me re-run*). The conduct loop automatically enters the §4c watch loop
and keeps watching the ticket row for the human's resolution (Accept / Reshape / Deny submitted from the
TaskDetailPanel on any device), continuing the instant it lands. **This is not optional and not automatic: you MUST arm the watch as a concrete action (§4c) before yielding the turn — never end the turn assuming the runtime will re-invoke you. "Surfaced the brief and stopped" is a bug; the only clean end-of-turn at a pause is an in-session answer you just received, or the ~90-min window expiry (graceful degradation). (Exception, B-693: in `--one-shot` the clean end-of-turn IS the exit — §4c's step-0 guard ends the run at this pause without arming; the conductor owns watching.)** State it plainly, e.g.: *"I'll keep watching
for your decision — resolve it here in the terminal or from the browser (Accept / Reshape / Deny) and I'll
continue automatically."* The watch is **bounded (~90 min, idle backoff)** and ends on **any** of three
co-equal exits: a browser resolution, an in-session/terminal answer, or the ~90-min timeout. On timeout the
loop is paused with **graceful degradation**: a later `/harmony-plugin:harmony-conduct <ticket>` resumes from the
ticket row (re-pass the flag to resume a partial/unattended/escalate run; absent a flag the resumed run is
controlled) — this is the **no-session degradation**: a browser resolution submitted while no session is
running simply **persists on the ticket row** and the next run applies it. Go to **§4c (Auto-pickup)**.

### 4c. Auto-pickup — consume a browser resolution in the live session (B-485 + B-500)

This is a **session-scoped watch with backoff** (locked param **D4**: a **session-/window-scoped background
poll that dies with the session** is permitted — *session-held v1*; a **persistent / cross-session daemon**
is still v2). Auto-pickup is the *running session* watching for the human's out-of-band browser resolution
and consuming it. The watch runs as a **background poll the session launches** (B-532), but it is bound to
the session's lifetime — it **dies with the session** (`pkill`ed on re-arm and on session end) and is
**NOT** a persistent/cross-session daemon and **NOT** a new write path. It changes only *where* the human
answers (the browser, on any device) versus requiring a session re-run; **it is orthogonal to delegation**
(§4b) — the human still resolves **every** controlled gate. Auto-pickup never makes a decision the human
didn't make; it routes the human's **actual** browser command to the owning gate skill, exactly as a
same-session answer would. **Auto-watch is the default (B-500):** after every controlled pause the conduct loop
enters this loop automatically — it does **not** ask the human to opt in and does **not** require a manual
re-run. **The one exception is `--one-shot` (B-693): a one-shot run never enters this section — it exits at
the pause via the step-0 guard below; the conductor owns watching.** The interactive default is otherwise
unchanged.

**The poll loop (bounded, idle-backoff, default-on).** After surfacing the brief at a controlled pause, the
conduct loop re-reads `mcp__harmony__get_task({ task_id })` on a bounded, idle-backoff schedule up to a **total
watch window of ~90 minutes** — long enough for the human to step away and resolve from the browser later,
bounded so an abandoned session doesn't spin forever.

**You MUST ARM the watch — "wait" is NOT automatic.** Polling across turns does not happen on its own: after
surfacing the brief you must schedule a *self-firing re-invocation* of this conduct loop before yielding the
turn, then end the turn. Do **not** just stop and assume the runtime will call you back — it will not, and the
watch silently dies (this is the B-531 bug). The *behaviour* — arm a self-firing watch after every
controlled/hard-floor pause — is the **durable contract**; the concrete mechanism below is a **swappable
recipe** (B-532 swapped the earlier Claude-Code `ScheduleWakeup` recipe for the bundled background poll
script below — the *recipe* changed, the *contract* did not; a persistent cross-session daemon would be a
further, separate change, still out of scope). (In `--one-shot` the arming imperative is inverted by the
step-0 guard below: the run exits at the pause instead — the conductor owns watching.)

**Claude Code — how to actually arm (the current recipe, B-532).** The watch is a **plugin-bundled
background poll script** — `dist/bin/poll.js`. It reads the ticket **IN-PROCESS** via the shared-core
`get_task` (`getTask`) — **not** MCP, **not** the CLI subprocess, **not** the self-executing committed
`dist/index.js` — with auth + project **pinned once at launch from `HARMONY_API_TOKEN`** (immune to a
mid-watch `~/.harmony` active-project switch). It exits the instant the human resolves — the **canonical exit
signal is `awaiting_human_input` clearing (true→false)** (B-611), after which it classifies what the human did
(state advanced / `pending_resolution` reshape / a Discuss request (`discuss-requested`, B-461) / an `edited-in-tool` request (B-1204) / `Parked` /
submitted elicitation answers (`answers-landed`, B-645) / a non-advancing sub-track accept) — it also exits on
`discussion-cancelled` (B-461: the active exchange went non-active WITHOUT the flag transition — a mechanical
cancel restores the flag directly) — or the ~90-min window expires. To arm it, after surfacing the
brief (or an elicitation round) **launch it in the background and end the turn**:

0. **THE ONE-SHOT GUARD (B-693) — checked FIRST, at this sole spawn site.** If the run carries
   `--one-shot`, do **NOT** arm: no `pkill`, no spawn — surface the pause exactly as §4 renders it, state
   the worker exit (*"exiting — the conductor owns watching; re-fire `harmony-conduct <ticket>` for the next
   leg"*), and **END THE RUN**. This guard lives at the ONLY place poll.js is ever spawned, so it covers
   **every** pause path — forward controlled gates, the **release** and **verify** hard-floor pauses, a
   **stale-patch** pause, and **elicitation rounds** alike — and a future new pause path physically cannot
   arm in a one-shot run, because arming only happens through this recipe. What the exit leaves on the
   ticket row is specified in *The one-shot exit contract* below. (Steps 1–3 are the interactive,
   non-one-shot path.)
1. **`pkill -f "dist/bin/poll.js <ticket>"`** first, to kill any prior poll still watching THIS ticket
   (idempotent re-arm). Also run this on session end so no poll outlives the session — the watch is
   session-scoped and must die with the session.
2. **`Bash(run_in_background)`** → `node ${CLAUDE_PLUGIN_ROOT}/dist/bin/poll.js <ticket>`. The ticket id is
   in the argv (greppable) precisely so `pkill -f` can target exactly this watch and so the watch self-cleans.
3. **End the turn.** The background process IS the watch — you do nothing between now and its exit.

On the script's exit your `run_in_background` re-invocation fires: **re-read `get_task` yourself** — the
script's stdout/exit code are *diagnostic only*; the conduct loop re-reads the ticket row and is the source of
truth. (These poll-exit re-reads may also use `view: 'meta'` — the classification fields below are all in
meta, B-684.) The **canonical signal a human resolved is `awaiting_human_input` clearing (true→false)**; once it
clears, classify what they did (state advanced / `pending_resolution` reshape / a Discuss request /
elicitation answers landed /
a non-advancing sub-track accept / nothing changed) — plus the one no-flag-transition exit, a mechanical
discussion cancel — consume it per the cases below, and **if it is still
pending, ARM AGAIN** (pkill the prior poll, re-launch, end the turn). The poll script owns the **cadence
(tunable):** first poll **~120s**; back off but keep each delay **under ~300s** while the human is likely
present; widen to a coarse tail (~900s) once clearly idle; stop at the **~90-min** window and degrade (case 7
below). Between launch and
exit you do nothing — the background poll IS the watch. The watch ends on **any** of three co-equal exits — a
browser resolution, an in-session/terminal answer, or the ~90-min timeout, whichever lands first. On each
re-read, the **exit gate is `awaiting_human_input` going true→false** — the moment that flag drops the human
resolved (in the browser or terminal); classify which resolution it was:

1. **State advanced — a browser accept/defer was applied** (`resolve_brief` ran from the web). The
   `workflow_state` moved forward (accept) or is now `Parked` (defer/deny), and `awaiting_human_input` is
   `false`. The web's accept/defer is the **mechanical** half (`resolve_brief` + the B-482 reconciliation
   guard). **The web already recorded the resolution as `human-in-browser`, and that record stands (B-734).**
   When you route to a gate skill's accept path below for the side effects, its `resolve_brief` is an
   idempotent no-op on the already-resolved brief and writes **no second event** — so the conduct loop neither
   re-records nor re-attributes a resolution it did not make. (`human-in-browser` is the web's value alone;
   the plugin's `resolve_brief` rejects it outright.) What remains is any **side effect** that only runs
   where the agent runs:
   - **Pure gate** (plan `plan-draft`): nothing further — the
     accept fully resolved mechanically. **Continue the loop at step 1** from the new state.
   - **Side-effecting DESIGN** (design sub-tracks, B-747): a web accept of a design brief resolved the
     sub-track **but wrote no acceptance criteria** (the web is mechanical-only; it cannot run the product
     track's criteria writes or the B-744 filing-pass self-heal). Route the human's **actual** accept to
     **`/harmony-plugin:harmony-design-decide <ticket>`'s accept path** so those writes land **in this
     running session**; its `resolve_brief` is idempotent on the already-resolved brief. Then continue the
     loop. If no session was running at the web accept, §1b's leg-start consume covers it on the next
     pickup — that is the path a conductor leg takes, since this consume branch only exists inside a live
     watch.
   - **Side-effecting CLARIFY** (`brief-review`, B-648): the web accept advanced Proposed→Clarified **but
     filed no ACs** (the web is mechanical-only; it cannot file the clarify-authored happy-path ACs).
     Route the human's **actual** accept to **`/harmony-plugin:harmony-clarify <ticket>`'s accept path**
     (the same path §4b uses for a synthesized accept, but here the human already accepted) so the ACs
     are filed **in this running session** — idempotent if already filed. If no session was running at
     the web accept, the design gate's self-heal covers it. Then continue the loop.
   - **Side-effecting DECOMPOSE** (`decomposition-proposal`): the web accept advanced Clarified→Decomposed
     **but created no children** (the web is mechanical-only; it cannot create children). Route the human's
     **actual** accept to **`/harmony-plugin:harmony-decompose <ticket>`'s child-creating accept path** (the
     same path §4b uses for a synthesized accept, but here the human already accepted) so the children are
     created **in this running session**; its `resolve_brief` accept is idempotent on the already-advanced
     parent. Then continue the loop.
   - **Defer/deny** → ticket `Parked` ⇒ **TERMINAL** (§5). A browser deny is the human's defer; the
     conduct loop never reverses it.
2. **`pending_resolution` present — a browser reshape (iterate).** `get_task`/`get_brief` returns
   `pending_resolution = { command: 'iterate', detail: <feedback> }`; `awaiting_human_input` is `false`
   (ball → agent) and the active brief is unchanged (the web did NOT advance state — it left the brief
   `active` for you to revise). **Run the LLM iterate in-session** (§4d). (A marker whose `command` is
   `'discuss'` or `'edited-in-tool'` is NOT a reshape — see cases 3 and 3a.)
3. **`discuss-requested` — a browser Discuss on the active brief (B-461).** The flag cleared and the
   marker is `pending_resolution = { command: 'discuss', detail: <remark> }` — the human wants a
   conversation on this brief, not a regenerated one. **Route to the OWNING gate skill** for the brief's
   `awaiting_human_reason` to open the discussion exchange on the active brief and **file round 1** per
   `skills/harmony-shared/elicitation-engine.md` §The discuss trigger (the remark seeds round 1; filing
   round 1 CONSUMES the marker — it clears `pending_resolution`). Brief resolution is suspended while the
   discussion is open. The round re-sets the flag and re-arms the watch.
3a. **`edited-in-tool` — a designer's "I've made edits in Figma" on an active design brief (B-1204).** The flag
   cleared and the marker is `pending_resolution = { command: 'edited-in-tool', detail: "I've made edits in Figma. <note>" }`
   — checked beside case 3 and BEFORE the reshape fallback in case 2, so it is never run as an iterate. **Route to the
   OWNING design gate** (`/harmony-plugin:harmony-design-decide <ticket>`), whose reconcile path
   (`skills/harmony-visual-handoff/SKILL.md` → Reconcile a designer's edits) reads the edits back over REST and
   recomposes the brief in place; that recompose consumes the marker, re-sets the flag and re-arms the watch.
4. **`answers-landed` — the human submitted an elicitation round's answers (or a force-quit) from the
   web (B-645/B-462).** The flag cleared and the task's `active_exchange` carries an unconsumed
   `answers_submitted_at` (or `force_quit_requested_at`) — checked BEFORE case 5, or an exchange answer
   would misclassify as a non-advancing accept and never be consumed. This is INPUT, not a resolution:
   **re-invoke the owning gate skill** for the exchange's `gate` (e.g. `clarifying` →
   `/harmony-plugin:harmony-clarify <ticket>`) — its resume path reads the answers via
   `get_elicitation` and consumes them (files the next round, which re-sets the flag and re-arms the
   watch; or concludes and proceeds to its draft). The conduct loop never answers, re-asks, or concludes
   an exchange itself — the gate skill owns the exchange; the conduct loop only routes the wake-up.
   **Exception — an `'incident'` exchange (B-1452):** it has no owning gate skill. Do not route it;
   run step 1a's incident release (`resume` → conclude and continue; `stop` → conclude, comment,
   park; anything else → re-file the release question).
5. **Flag cleared, state unchanged, no `pending_resolution`, no exchange marker — a non-advancing accept
   (B-611).**
   `awaiting_human_input` went `false` but `workflow_state` did NOT move and there is no reshape marker. This
   is a **design sub-track accept** whose brief was composed with `pending_activity: null` — it records the
   sub-track decision **without advancing state** (state advances to `Designed` only once *all* required
   sub-tracks are accepted; an accepted non-last sub-track clears the flag but leaves the ticket at
   `Decomposed`/`Designed`-in-progress). This is a **real resolution, NOT a timeout**: **continue the loop at
   step 1** — re-invoke the design gate (`/harmony-plugin:harmony-design-decide <ticket>`) to file the **next**
   required sub-track, which re-sets `awaiting_human_input = true` and re-arms the watch. (Before B-611 the
   poll watched only the three *consequences* — advance / reshape / park — so this flag-only clear was missed
   and the watch false-timed-out at ~90 min.)
6. **`discussion-cancelled` — a mechanical cancel restored the brief (B-461).** The ONE exit that fires
   WITHOUT the flag's true→false transition: the baseline's active discussion exchange went non-active
   (status changed / row gone) while `awaiting_human_input` stayed `true` — the web's cancel ("never mind
   — keep the brief as it was") concluded the exchange `'abandoned'` and restored the flag directly, so
   the flag gate alone would miss it (the B-611 blind-spot class). Nothing to redraft and no claims:
   **re-read the ticket and resume the pause on the untouched brief** (re-surface it per §4) and
   **re-arm the watch**.
7. **Nothing changed** within the **~90-min** watch window (`awaiting_human_input` still `true`) →
   **poll-window expiry**: fall back to graceful degradation — tell the human to re-run
   `/harmony-plugin:harmony-conduct <ticket>`; the resolution (if any) persists on the ticket row; **end the
   turn**. The next run resumes from the ticket row (the no-session degradation). Do not keep an indefinite
   watch.
8. **`unwatchable` — the watch had nothing to wait for (B-691).** The poll exits early with
   `{"reason":"unwatchable","polls":N}` (exit code 3): the ball was never with the human, so this watch
   could never fire. It means the watch was armed against a **non-pause** — the ticket was not awaiting
   a human when it was armed and no pause appeared. Do **NOT** treat this as a resolution and do **NOT**
   silently re-arm: re-read the ticket, and
   - if the ticket **is now awaiting a human** (a pause landed after the poll gave up), surface it per
     §4 and arm a fresh watch — the ordinary case, no human action needed;
   - otherwise **file a `worker-question` elicitation round** per §4e naming what happened: the run
     believed it was waiting on you, and it was not. This is the one channel that renders on both the
     web and the terminal — the conductor discards worker stdout (B-697), and inventing a new
     `awaiting_human_reason` reaches only the Manual-override fallback (B-745), whose semantics are
     wrong for this. Then end the turn; the round is a clean human pause, not a failure.

   **The arming discipline this exit exists to enforce: never arm a watch before the pause is filed.**
   Compose the brief (or file the elicitation round) FIRST, confirm `awaiting_human_input` is `true`,
   and only then arm. The watch now recovers from a mis-ordered arm on its own — the baseline rolls, so
   a pause that appears after arming is still witnessed — but an arm against a ticket that is not
   pausing at all is a bug in the caller, and this exit is how it surfaces instead of costing a silent
   ~90-minute window.

**Accept-with-remark (B-503) — an ADJUNCT to cases 1 and 5, never a replacement.** The flag cleared, the
state advanced (case 1) or a non-advancing sub-track accept resolved (case 5), AND `get_task` shows an
unconsumed `pending_remark: { brief_id, reason, detail, decision_ref, referent }` (the poll's exit detail carries the same field
alongside its trigger — an accept WITH a remark both advances state AND carries the remark; report and
handle BOTH, the B-611 swallow class). Handle it in two steps, strictly ordered:

1. **Run the normal consume for the resolution itself** — case 1's (or case 5's) handling exactly as
   written above. The remark never changes what the accept did.
2. **Then interpret the remark** (`detail`), by weight:
   - **LIGHT amendment** — the promoted decision stays the same decision (a wording fix, a clarifying
     constraint, a small addendum): apply it to the promoted knowledge entry via
     `mcp__harmony__update_knowledge_entry({ entry_id, content, provenance: "agent-on-behalf:human-in-browser" })`.
     **Always `human-in-browser` here specifically (B-1021):** this light-amendment path only ever fires
     in response to a browser-submitted accept-with-remark — there is no other route to it — so the human's
     decision behind this agent-executed write is always the web's, never a session's. **Amend the
     REFERENT, never a re-authored copy of it (B-866).** `pending_remark.referent` names what the accept
     actually promoted:
     - `status: 'entry'` — `entry_id` + the entry's live `content`. Amend THAT entry, from THAT text.
     - `status: 'reconstructed'` — the entry could NOT be read; `content` is a LOCAL projection of the
       brief's doc and `warning` says why. **Re-read the entry (`get_knowledge_entry`) before amending**,
       and if it still cannot be read, say so to the human rather than writing over it from the
       reconstruction. A reconstruction presented as the stored text is how an amendment lands on prose
       nobody has.
     - `status: 'unavailable'` — there is nothing to amend. Surface it; do not invent a target.
     Note the entry's body is now a DERIVED projection of the ratified brief (B-866), so an amendment
     that would change the DECISION belongs in the substantive branch below, not here — amending the
     projection in place makes it disagree with the brief it is stamped as derived from.
   - **Run-scoped downstream instruction** — e.g. *"auto-accept decompose if the proposal is no-split"*:
     honored for THIS run only, consumed once, and routed through *The delegation test* with the
     **floor-veto** (`src/tools/floor-veto.ts`, the single source of truth): release
     (`release-decision-pending`), verify (`verification-ack-pending`), a stale-patch review
     (`stale-patch-review`), and a decision-only ticket's deliverable gate can **NEVER** be pre-accepted
     by a remark — when the veto fires, surface the gate and pause instead (state the veto's `why`).
   - **SUBSTANTIVE remark** — it would change the decision that was accepted: **NOT absorbed**. Write a
     trail comment and re-surface it to the human (the decision the human accepted stands until the human
     revises it — the conduct loop never silently re-decides). A recompose made to answer the remark — here, or
     at a downstream gate that folds it in — passes `revision_cause: { source: 'accept-remark', lines: [<the
     remark, verbatim>] }` and no `iterate_feedback` (§Stating the cause of a redraft, B-1017).

In all handled cases: `mcp__harmony__add_comment` the remark + the action taken, **THEN** call
`mcp__harmony__consume_accept_remark({ brief_id })`. **Consume-after-apply:** never mark the remark
consumed before the apply completes — a crash between apply and consume re-surfaces the remark (safe,
idempotent); the reverse order silently loses it.

**The in-session (terminal) exit (B-500).** The watch also ends the moment the human answers in the **running
session (the terminal)** — accept / feedback / defer typed here. That is a normal in-session answer: handle it
via §4's "If the human answers in this same session" path and **stop polling immediately**. The watch must
never outlive a human who has already responded in-session — in-session and browser answers are **co-equal
exits**, whichever lands first.

**Hard floor in the consume path (AC7).** release (`release-decision-pending`) and verify
(`verification-ack-pending`) are consumed **ONLY from a human-submitted browser resolution — NEVER
conduct-loop-synthesized.** Auto-pickup does not change this: the conduct loop still never *synthesizes* a
release/verify accept (the §4b auto-advance excludes them in every mode). But when it detects that the
**human** clicked Accept on a release/verify brief in the browser (the human IS the one accepting — the
floor holds by construction), it consumes that human decision and runs the side effect **in the running
session** by routing to `/harmony-plugin:finish-work <ticket>`:
- **release**: the web accept of the release brief clears the flag but **leaves the ticket at Built**
  (the release brief carries `pending_activity: null` — Built→Deployed is SYSTEM-on-deploy-success, not
  human-accept; see finish-work O1/O2). So on detecting a human browser-accept of release (flag cleared,
  still `Built`, no `pending_resolution`), route to `finish-work` to run the **merge + deploy** in-session;
  finish-work advances Built→Deployed only after the deploy actually succeeds. Note that finish-work's O1
  re-confirms the accept from its **`brief_resolved` entry** — which the web wrote (B-734) — and not from
  the row shape; a live-observed flag flip here and that recorded entry are the same event seen twice.
- **verify**: likewise route to `finish-work`'s verify step on a human browser-accept; it advances
  Deployed→Verified.
If the human did NOT act (no browser accept), release/verify stay paused — the conduct loop waits or the watch
window expires; it never advances them itself.

### The one-shot exit contract (B-693 — the worker half, joint with B-696)

A `--one-shot` run is the Conductor's worker: it advances one leg and hands back. It writes **no
separate exit status — the ticket row IS the contract**; the conductor classifies the outcome purely from the
row shape the exit leaves behind (daemon spec §3 step 4):

- **Clean human pause** — `awaiting_human_input: true` plus an active brief or elicitation exchange
  (**release and verify pauses included** — the hard floor is a clean pause like any other) → the conductor
  waits for the human.
- **Terminal** — `Verified` / `Cancelled` → the conduction is done. A `Parked` ticket is still a clean
  place to stop, but the conductor PARKS the conduction (`ticket-parked`, stays on Live with Resume) rather
  than completing it (B-1107).
- **Split-umbrella report-and-stop** — `Decomposed` with non-archived children, `awaiting_human_input:
  false`, no active brief (§5's report-and-stop): a **legitimate clean exit** — the conductor must NOT
  classify it as dirty; how the conductor proceeds from it (conduct the children / park-and-flag) is B-696's
  decision, not this skill's.
- **Anything else = DIRTY** → the conductor parks the conduction and flags the human. This **explicitly
  includes a TORN pause: `workflow_state` advanced but no composed brief** (a crash in the
  advance→compose window). A torn pause must never be mistaken for a clean one — it is the same flag+row
  atomicity family as **B-498** (the browser reshape's single-RPC write); both exit-contract owners stay
  consistent with that classification. **`finish-work` O1 now agrees (B-734):** it used to read that very
  shape at `Built` as "the human already accepted" — the direct contradiction of this line — and has been
  re-keyed onto the `brief_resolved` accept entry, so a torn pause can no longer be resumed into a merge.

Suppression is total by construction: the step-0 guard sits at the sole poll.js spawn site, so a one-shot
run leaves **no background watch process** — `pgrep -f "dist/bin/poll.js"` after a one-shot exit finds
nothing armed by this run (the AC2 live check).

### 4d. Run the LLM iterate on a browser reshape (B-485 — AC3)

A browser reshape handed you `pending_resolution = { command: 'iterate', detail: <feedback> }` on the
**active** brief, with `awaiting_human_input = false`. This is the one piece of model work the browser
*cannot* do (the mechanical-vs-LLM boundary, `90b17075`): the browser captured the human's intent
mechanically; **the LLM iterate runs where the agent runs — here**. Consume it:

0. **First, check whether the feedback grew the UPSTREAM scope — if so, RECOMMEND a revise-scope back-up
   instead of cramming it into this gate (B-519, agent-proposed path).** Before re-composing, read whether
   `detail` (or your own analysis of it) materially expanded the ticket's scope or design beyond what an
   in-gate iterate can honestly absorb — i.e. the *upstream* spec/decompose decision the current gate built on
   is now too narrow. If it did, the honest move is to **back up a phase**, not stuff the broadened scope into
   the current brief. **Surface a revise-scope RECOMMENDATION** by delegating to
   `/harmony-plugin:harmony-revise-scope <ticket>` (it drafts the target gate + broadened-scope summary +
   supersede-list vs keep-list and files a `revise-scope-review` brief). This is **a proposal the human
   accepts like any other recommendation** — same brief surface, same accept verb; **the conduct loop never
   reverts state itself** (only a human accept executes the back-up). After delegating, resume the loop at
   step 1: on accept the ticket is at the target discovery milestone and the loop drives forward from there; on
   reject the human declined the back-up, so fall through to the in-gate iterate (step 1 below) and address the
   feedback within the current gate. If the feedback is *within* the current gate's scope (the common case),
   skip this and just do the in-gate iterate.

1. **Re-compose the brief reflecting the feedback.** Re-invoke the **owning gate skill** for the brief's
   `awaiting_human_reason` (e.g. `harmony-clarify` for `clarification-draft`, `harmony-design-decide` for a
   design sub-track) so it revises its draft **incorporating `detail`** and re-calls
   `mcp__harmony__compose_brief` — the same in-place `iterate` path a same-session "iterate <feedback>"
   takes (the recompose passes only `iterate_feedback` = `detail`; the sender is derived —
   §Stating the cause of a redraft, B-1017). `compose_brief` updates the active brief in place and **bumps
   `iteration` (+1)**, and re-sets
   `awaiting_human_input = true` (the brief is awaiting the human again ⇒ B-492 **'Needs human'**).
2. **The consumed marker is cleared by the re-compose.** `compose_brief` nulls `pending_resolution` on the
   active brief as part of the in-place iterate write — so re-composing the brief (step 1) *is* the consume,
   and the same reshape is not re-consumed on the next poll. You do not clear the marker yourself (the
   conduct loop owns no brief-write tool); the gate skill's re-compose does it for you. The invariant that
   matters: the marker must not survive to be re-consumed — and `compose_brief` guarantees it.
3. **The iterate loop closes through the browser.** The re-composed brief (iteration+1) now reflects the
   feedback and the ball is back with the human ('Needs human'). **Resume §4 (surface the brief + pause)** —
   and you may again offer auto-pickup (§4c) so the human iterates entirely from the browser.

The reshape is **not** an accept and **not** a state advance — it is a revise-and-resurface. The conduct loop
never accepts on the human's behalf here; it only does the LLM work the browser deferred to the agent.

### 4e. Filing a worker-question — when the RUNNING SESSION itself hits a judgment call or capability denial (B-733)

Everything in §4/§4c/§4d covers the human's decision on a brief the conduct loop (or a gate skill) has
already drafted. This section covers the opposite direction: **the running session itself** — this
conduct loop, or a gate skill it is currently delegating to — hits genuine mid-run uncertainty with
no gate brief that fits: a load-bearing judgment call it cannot safely make alone, or a capability
denial it correctly declines to route around (e.g. an `Edit` denial on a repo outside this skill's
remit — never quietly route around a denial with a different tool). **"Should I build?" is never a
worker-question (B-1067):** an accepted `plan-draft` brief authorises the build gate — worktree,
commits, push, PR — in the same leg; the only build-gate worker-questions are a capability denial
(B-784) or a plan step that cannot be executed as written. **Never write the question to
stdout and end the turn.** File a `worker-question` elicitation round instead, per
`skills/harmony-shared/elicitation-engine.md` §The worker-question trigger — the SAME B-645 substrate
every other trigger in this skill already uses, reused unchanged. `harmony-build`-delegated build work
reports upward via the literal `WORKER-QUESTION:` marker (`start-work` parses it and files the round on
`harmony-build`'s behalf); the conduct loop session files directly for its own judgment calls / denials.

**This is a clean pause, not a park.** Filing the round sets `awaiting_human_reason:
'elicitation-round'` — loop step 2's existing "elicitation-round → ALWAYS wait" handling applies
unchanged: surface the round, then **arm the §4c watch and end the turn** exactly as any other
elicitation pause (in `--one-shot`, the step-0 guard exits here instead of arming — same clean pause,
no watch; the conductor's worker-exit classifier already reads a filed round as `clean-pause` generically
off `awaiting_human_input`, per the one-shot exit contract's "an active brief or elicitation exchange").
Never `no-progress`, never a silent stall.

**A staged `pending_resolution` you can only partially apply** — the reciprocal case, where a human's
own staged browser resolution is what turns out to be partly unexecutable — is handled per
`skills/harmony-shared/elicitation-engine.md` §Resuming onto a staged pending_resolution you can only
partially apply: apply everything you structurally can, scope the round to the blocked residue only,
and file the round before recomposing the brief (crash-safety ordering, never wholesale-discard an
actionable resolution).

**The backstop invariant.** Before this session voluntarily ends its turn, it must leave the ticket in
exactly one of: state advanced normally, an explicit park with an authored reason, or an open
elicitation round. No other voluntary stop exists — writing a question to stdout and exiting is never
one of the three. (Involuntary termination — a SIGKILL/OOM'd worker — is out of scope for this
invariant; that is the conductor's dirty-exit classifier's domain.)

This is the interactive-session instance of the shared **clean-exit contract**
(`skills/harmony-shared/clean-exit-contract.md`) — read it for the full doctrine and its conductor-side
mechanical enforcement. Concretely, it ALSO requires: before ending the turn, leave at least a progress
comment when real repo work landed (a commit, a branch push, a PR update) but no state-advancing write
was yet possible — the state-advanced/park/elicitation-round trichotomy above covers the BOARD half of
the invariant; this covers the REPO half, which the trichotomy alone cannot see (a leg can advance
nothing on the board while still having pushed real, findable work). A ticket that silently carries
finished work with no comment trail is indistinguishable from one where nothing happened — the conductor's
`repo-active-board-silent` park reason (B-792) is what catches this mechanically for a conductor-driven
leg; an interactive session has no such backstop and must self-enforce it here.

### 4e-i. Incident protocol (B-1452) — you exposed a credential outside the worker

The one trigger: this leg (or a gate skill or build it delegated to) discovers that it exposed a
credential outside the worker — pushed, posted or sent it somewhere it can be read. Then:

1. **Stop the ticket's work at once.** Make NO further commit, push, revert, history rewrite, cleanup
   or any other change.
2. **Raise it:** `mcp__harmony__raise_incident({ task_id, kind: 'credential-exposure', what, where,
   human_steps })` (or `harmony incident raise` on the CLI). It files the incident round; the ticket
   now waits for a human and the conductor launches nothing.
3. **Name exactly what only a human can do** in `human_steps`: revoke or rotate the credential, rewrite
   the history that carries it, delete the comment.
4. **Never repeat the secret** in any argument, comment or output — describe it, never quote it.
5. **Never report it only in a comment**: the incident round is the report.
6. **End the turn.** The open round is the clean pause (in `--one-shot`, exit as at any elicitation
   pause). A delegated `harmony-build` that could not run the CLI ends its report with a
   `WORKER-INCIDENT:` marker, and `start-work` raises it on its behalf.

Full doctrine: `skills/harmony-shared/clean-exit-contract.md` §Incident protocol. The next leg's
release handling is step 1a.

### 4f. The turn-end gate — the backstop is now MECHANICAL, not just discipline (B-870)

Everything in §4e is the rule; this is the **mechanism that enforces it**. The plugin ships a Claude Code
`Stop` hook (`hooks/stop-gate.sh`) that runs when a session tries to end its turn. If this session left a
conduct breadcrumb (§0), the hook re-reads the ticket row and, unless the row is one of the sanctioned
shapes, **blocks the turn-end and tells you which remedy to take**. The gate is a floor under the
discipline, not a replacement for it — write the board first and the gate never fires.

**The four shapes that let a turn end.** These are the SAME list the conductor's worker-exit classifier uses
(`src/daemon/classify.ts`'s `isCleanRowShape`, shared verbatim — one list, not two paraphrases):

1. **`awaiting_human_input: true`** — you composed a brief or filed an elicitation round and the ball is
   genuinely with the human;
2. **a terminal `workflow_state`** — `Verified` / `Cancelled` / `Parked` (a park carries an authored reason);
3. **`Decomposed` with ≥1 non-archived child** and the flag down — the split-umbrella report-and-stop;
4. **no breadcrumb at all** — the session is not driving a ticket, so there is nothing to enforce.

**What the block says.** The block reason names the row it read and the three remedies: *compose the brief*,
*file an elicitation round*, or *defer/park with a reason*. It also names the fourth move, which is usually
the right one for a small question: **decide it yourself, record the decision and its rationale as a ticket
comment, and keep going** (`skills/harmony-shared/elicitation-engine.md` §Below load-bearing).

**It degrades, it never wedges.** The gate blocks the same turn-end at most **twice**; the third attempt is
allowed through and prints a loud line naming the row state it could not classify. Any failure — the row
query erroring, timing out, a malformed payload, a broken CLI — **fails open**: the stop is allowed. And an
operator can switch the gate off for their own session by exporting `HARMONY_STOP_GATE_OFF` in their shell
profile; the hook logs a line whenever that switch is active. (It is deliberately absent from every
conductor/container profile, so a worker can never run with the gate silently off.)

**A milestone or finding comment mid-build is not a stopping point.** Posting *"tests are green, moving to
the release gate"* or *"found an adjacent bug, rolled it into the follow-ups comment"* is a **progress
write, not a pause**: post it and **continue in the same turn**. A comment does not set
`awaiting_human_input`, so it leaves the ball with you — ending the turn on one is precisely the silent
stall this gate exists to catch. The only comment that legitimately precedes a turn-end is the clean-exit
contract's clause (b) progress note, and even then the turn ends because the ticket reached one of the four
shapes above, not because the comment was posted.

**`AskUserQuestion` is never a pause vehicle in a ticket-driving session.** Flat ban, no exceptions, at
every gate and in every delegated gate skill. It is terminal-only: the board never sees it, a conductor worker
cannot render it, and its answer lands in no rounds history — so a question asked that way is invisible to
the human on the web, unanswerable in an unattended run, and leaves no provenance trail. Every question that
reaches the human from a conducted session goes through the board: a **composed brief** or a **filed
elicitation round**. Outside ticket-driving sessions `AskUserQuestion` remains a perfectly good tool; inside
one it is a bug.

### 5. Terminal conditions — when the loop ends (not pauses)

The loop **ends** (does not pause for resume) when, after re-reading the ticket at step 2:

- `workflow_state === 'Verified'` → done. Report: *"<ticket> is Verified — conducted from <start state> to
  Verified."* (Even an unattended run reaches Verified only after the human resolved release + verify.)
- `workflow_state === 'Parked'` or `'Cancelled'` → the human deferred/cancelled at a gate. Report where it
  parked and why, and stop. (A deferral authored its own `deferral` knowledge entry via the gate skill —
  the conduct loop does not author it. Note: a deferral only ever happens at a controlled pause — the
  conduct loop's synthesized accept never defers.)

- `workflow_state === 'Decomposed'` **with children** (split umbrella, loop step 5) → **report-and-stop**:
  the conduct loop rendered the umbrella report and ends the run *on the parent*. This is a **third kind** of
  stop, distinct from the two above and from a brief-pause: it is **not** a true terminal (the parent is not
  Verified/Parked/Cancelled — it will still complete via the roll-up) and **not** a controlled pause (no
  brief, `awaiting_human_input` stays false — there is nothing for the human to decide here). It simply ends
  *this run*, and is **resumable**: re-running `/harmony-conduct <umbrella>` reconstitutes from the ticket
  row — if the B-471 roll-up has since advanced the parent to Deployed, the loop resumes at the verify hard
  floor; to Verified → reports terminal; still Decomposed-with-children → re-renders the umbrella report. The
  conduct loop never auto-advances it (dial-independent — no decision to delegate).

Everything else is a **pause**, not an end: the loop is always resumable from the ticket row. (The umbrella
report-and-stop above ends *the run* but is likewise resumable — it is a stop, not a dead end.)

## Deliverable gate resolution (B-1384)

Before every state→gate route and delegation test, read `get_task.deliverable` and follow `harmony-shared/gate-routing.md`'s marker table. It overrides older bare-label wording: decision-only at Clarified MUST decompose and design, never fast-forward. Capture-only completes at clarify only with the installed guarded capability. A conflict or unavailable capture capability files a worker-question and cannot advance. Both completing gates remain human-required despite flags or per-gate overrides. At Designed, recover an already announced human completing accept after pending payload consumption, or compose completion on the existing design decision; never route a legacy decision-only ticket to plan/build. Before ordinary unlabelled Designed routing, run the shared B-927 no-code recognition/send-back procedure. Tickets with implementation owed retain the canonical gate table and orchestrator accepts.

## The controlled contract is intact (phase-2a guarantee)

Phases 2b + 2c are **strictly additive**. With **no flag**, this skill behaves *identically* to phase 2a:

- It does **not** auto-advance any gate (the delegation test returns "never" for `mode = controlled`).
- It does **not** synthesize any accept — every gate goes to the controlled pause (§4).
- It does **not** call `resolve_brief`, `record_decision`, or any write that makes a gate's decision — it
  delegates those to the owning gate skill, where the human's resolution lives.
- It does **not** edit code, commit, push, or merge — those are the build/release gate skills' jobs.
- The risk-class floor and the `--escalate` judgment only ever *add* a pause; with no flag there is nothing
  to add a pause to (controlled already pauses everywhere), so the no-flag run is byte-for-byte 2a.

Delegation is **opt-in per run**, **dial-capped**, and **floored**:

- It auto-advances a gate ONLY when the human passed an explicit `--pause-at`/`--unattended`/`--escalate`
  flag for this run, AND the workspace dial permits it (a `cautious` dial vetoes all delegation —
  `--escalate` included — announced).
- It NEVER crosses the hard floor: release (merge + deploy) and verify always surface for a human, even
  under `--unattended`/`--escalate`; one-way/irreversible decisions always require a human.
- The **risk-class floor** (auth / data-migration / irreversible-destructive / shared-core) **pauses a
  delegated gate only in `--escalate`** (B-516) — there it surfaces for a human at EVERY dial level, even when
  `--escalate` judged the gate routine, and the pause names the class that tripped it. In
  `--unattended`/`--pause-at` the floor does **NOT** pause mid-run (**no exceptions — not even
  `irreversible-destructive`**); the tripped classes are recorded and surfaced on the **release brief**, where
  the human reviews them at the hard floor. (Rationale: nothing executes irreversibly before release; the
  release+verify hard floor already covers irreversibility, so a mid-run pause would only override the human's
  explicit `--unattended` control choice.)
- In `--escalate`, a gate the conduct loop judges genuinely worth a human opinion surfaces (and resumes on the
  next flagged re-run); a gate judged routine (and floor-clean) is decide-and-recorded with no pause.
- An auto-advanced / decide-and-recorded gate records the SAME Accepted decision a controlled run would —
  only the human pause is skipped, via the owning gate skill's existing accept path (no new write path for
  `--escalate`).
- An unknown/misspelled flag, an unknown `--pause-at` gate, or more than one delegating flag together, is
  an ERROR — never a silent delegation.

Browser auto-pickup (B-485) is **orthogonal and equally non-decisional**:

- It is the **default at each pause** (B-500 — the conduct loop auto-watches without asking and without
  requiring a re-run) and **session-scoped** (D4 — a session-/window-scoped background poll that **dies with
  the session** is permitted, via B-532's bundled `dist/bin/poll.js`; a persistent/cross-session daemon is
  still v2). The watch is **bounded (~90 min, idle backoff)** and ends on **any** of three co-equal exits — a
  browser resolution, an in-session/terminal answer, or the ~90-min timeout; on timeout it degrades to
  today's persist-and-resume.
- It **never makes a decision the human didn't make.** It consumes only the human's *actual* browser verb
  (Accept / Reshape / Deny) and routes it through the same owning-gate-skill path a same-session answer
  takes. Accept ≠ synthesized — it is the human's, just submitted from the browser.
- A reshape runs the LLM `iterate` (re-compose in place, iteration+1, ball back to 'Needs human') — it is
  **not** an accept and advances no state; the iterate loop closes through the browser.
- **Hard floor unchanged:** release/verify are consumed ONLY from a human-submitted browser resolution,
  never conduct-loop-synthesized; their side effects (merge+deploy, prod-observe) run in the running session
  via `finish-work`.
- It is **orthogonal to the `--pause-at`/`--unattended` selector** — auto-pickup changes *where* the human
  answers a controlled gate, not *whether* a gate is controlled.

`--one-shot` (B-693) is **orthogonal and equally non-decisional**:

- It changes only what happens **at** a human pause — exit instead of arm-and-wait. Gate behaviour, the
  delegation test, the risk-class floor, and the hard floor are untouched in every mode.
- It never weakens B-500's interactive auto-watch default — a run without the flag arms exactly as today.
- The exit leaves the decision surface intact: the pause persists on the ticket row (the no-session
  degradation is the designed path), and the conductor — or a human re-run — picks it up from there. The row
  shapes it may leave are pinned in *The one-shot exit contract* (torn pause = dirty, B-498 family).

## Still out of scope (later phases)

- **Quantitative risk *score* / circuit-breaker tuning** (B-458 phase 2d and beyond): the floor here is a
  deterministic, binary class detector (`detectRiskClasses` in `src/tools/risk-class.ts`) — present/absent
  per class, conservative-on-ambiguity by design (B-516 scope-aware: negation/word-sense/clean-diff
  down-weight trim the *clear* false-positives only). The conduct loop does not compute a numeric risk score,
  learn a threshold, or trip a rate-limit-style circuit-breaker. The hard floor, the dial ceiling, the
  risk-class floor (now `--escalate`-scoped for its pause, B-516), and the `--escalate` judgment are the
  guards in 2c.
- **Skills reading the dial generally** (F5 / B-355): the dial mirror here exists for the conduct loop's
  cautious kill-switch; a shared/db-driven trust source replaces the hand-maintained mirror in
  `src/tools/trust-model.ts` (see its drift-sync note) later.

## Follow-up comment protocol (B-1193)

When buffering or draining findings, follow `skills/harmony-shared/disposition-discipline.md`'s exact append-only versioned protocol: first line `Follow-ups rollup v1 id=<key>`, full item snapshot `- [do-now|defer-with-trigger|drop] id=<item-key> <text>` (choose exactly one tag); drain first line `Follow-ups rollup drained v1 id=<key>` with each item's terminal disposition and evidence. Preserve rollup/item keys, replace snapshots by appending, and use a new rollup key after drain. Never rewrite another author's comment. A split umbrella, capture-only, decision-only, Parked or Cancelled host has no release gate: route to a live release-bearing ticket whose gate is next or drain as the host leaves the flow. Resolve legacy/malformed records explicitly. Keep the four outcomes and drain → surface → verify unchanged; surface the drained buffer on the release brief.

## Completing-accept context consume (B-1388)

On every pickup, after pending acceptance consumption and any B-1384-authorized completing fast-forward, run the shared `harmony-shared/project-context.md` consumer for an inception proposition/S2 ticket before terminal routing. The same consumer runs after an in-session completing accept. It refreshes accessible context or reports pending source ids without changing the completed acceptance. Never skip this because the re-read already says Verified.
