# Conduct — the interactive-session companion to `harmony-conduct`

This file holds the parts of `skills/harmony-conduct/SKILL.md` that only an **interactive** conduct run
executes: the progress overview, the interactive pause wording, the §4c watch arming and poll-exit
handling, the controlled-contract restatement and the out-of-scope list. A conduct run **without**
`--one-shot` reads it at start, before step 1. A `--one-shot` leg never needs it: it exits at every pause
(the one-shot guard and exit contract stay in the skill itself). The text is moved verbatim (B-1536); its
section names and § numbers are the skill's own, so a citation such as "§4c" or "case 1" resolves here.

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

### 4. Surface the brief + pause for the human's decision — the interactive pause wording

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

### 4c. Auto-pickup — the interactive watch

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

#### The interactive arming steps (not one-shot; step 0, the one-shot guard, stays in the skill)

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

**The in-session (terminal) exit (B-500).** The watch also ends the moment the human answers in the **running
session (the terminal)** — accept / feedback / defer typed here. That is a normal in-session answer: handle it
via §4's "If the human answers in this same session" path and **stop polling immediately**. The watch must
never outlive a human who has already responded in-session — in-session and browser answers are **co-equal
exits**, whichever lands first.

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
