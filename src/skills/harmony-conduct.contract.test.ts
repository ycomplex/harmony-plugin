import { describe, it, expect } from 'vitest';
import { readSkill, readSharedDoc, referencedHarmonyTools } from './skill-contract.js';
import { registerTools } from '../tools/index.js';

const REGISTERED = new Set(registerTools().map((t) => t.name));

describe('harmony-conduct skill contract', () => {
  const skill = readSkill('harmony-conduct');
  // B-1536: interactive-only text (progress overview, §4 pause wording, §4c watch + poll-exit cases,
  // controlled-contract restatement, out-of-scope list) moved here; its pins are re-homed, not weakened.
  const interactive = readSharedDoc('conduct-interactive');

  it('has valid frontmatter', () => {
    expect(skill.frontmatter.name).toBe('harmony-conduct');
    expect(skill.frontmatter.description).toBeTruthy();
  });

  it('references only real registered MCP tools', () => {
    for (const tool of referencedHarmonyTools(skill.body)) {
      expect(REGISTERED.has(tool), `unknown tool mcp__harmony__${tool}`).toBe(true);
    }
  });

  it('revokes NOTHING on the worker launch path — no Write/Edit/NotebookEdit disallow, and no git disallow (B-722, B-1114)', () => {
    // B-1114: Claude Code applies an invoked skill's `disallowed-tools` to the rest of the headless
    // session, subagents included, overriding --dangerously-skip-permissions and the harmony-build
    // agent's permissionMode. Every daemon build leg enters through THIS skill before delegating to
    // start-work / harmony-build, so a Write/Edit revocation here blocked every build (B-1108 ×2,
    // B-1105, 2026-10-12/13 — three legs, zero edits). "The conductor never edits" is prose enforced by
    // delegation; it must never be a tool revocation on the launch path.
    const disallowed = skill.frontmatter['disallowed-tools'] ?? '';
    expect(disallowed).not.toMatch(/\bWrite\b/);
    expect(disallowed).not.toMatch(/\bEdit\b/);
    expect(disallowed).not.toMatch(/NotebookEdit/);
    // B-722: the conductor orchestrates gates that legitimately run git.
    expect(disallowed).not.toMatch(/git commit/);
    expect(disallowed).not.toMatch(/git push/);
    expect(disallowed).not.toMatch(/git merge/);
  });

  it('every skill a worker leg can invoke leaves Edit, Write and git available (B-1114, B-1117)', () => {
    // B-1117 widened the set from the four launch-path skills to EVERY skill the conduct loop (or an
    // auto-approved leg) can invoke in the same session: a discovery skill's git revocation reached
    // B-1115's build gate and denied its commit.
    for (const name of [
      'harmony-conduct', 'harmony-fasttrack', 'start-work', 'finish-work',
      'harmony-clarify', 'harmony-decompose', 'harmony-design-decide', 'harmony-next',
      'harmony-revise-scope', 'harmony-stale-patch', 'harmony-visual-handoff', 'harmony-research',
      'harmony-inception', 'harmony-queue',
    ]) {
      const disallowed = readSkill(name).frontmatter['disallowed-tools'] ?? '';
      expect(disallowed, `${name} must not revoke Edit — a build leg enters through it`).not.toMatch(/\bEdit\b/);
      expect(disallowed, `${name} must not revoke Write`).not.toMatch(/\bWrite\b/);
      expect(disallowed, `${name} must not revoke git commit/push/merge (B-1117)`).not.toMatch(/git (commit|push|merge)/);
    }
  });

  it('CONTROLLED DEFAULT: the no-flag run pauses at every gate (the core contract, intact in 2b)', () => {
    const body = skill.body.toLowerCase();
    // The default (no flag) route pauses and surfaces every decision — unchanged from phase 2a.
    expect(body).toContain('pause');
    expect(body).toContain('every gate');
    // With no flag the skill does not auto-advance — phase 2b is strictly additive over the 2a default.
    expect(body).toMatch(/no .*--unattended|never.*auto-advance|does not\b.*auto-advance|not auto-advance/);
    // The controlled-default guarantee is stated explicitly.
    expect(body).toMatch(/controlled default|default.*controlled|behaviou?rally identical to phase 2a|identical.*to phase 2a/);
    // The phase boundary is still named so the lineage (2a core) and the later phases are unmistakable.
    expect(body).toContain('2a');
    expect(body).toMatch(/2b|2c|2d/);
    // The deterministic risk-class floor ships in 2c; only the quantitative *score* / breaker-tuning is
    // scoped OUT (2d+). The floor itself is now in-scope, so we assert the deferral is about the SCORE.
    // B-1536: the out-of-scope list moved to conduct-interactive.md.
    expect(interactive.toLowerCase()).toContain('circuit-breaker');
    expect(interactive.toLowerCase()).toMatch(/risk score|numeric risk|quantitative risk/);
  });

  it('RISK-CLASS FLOOR (2c): a non-discretionary floor that names the risk classes it detects', () => {
    const body = skill.body.toLowerCase();
    // The four classes are named.
    for (const cls of ['auth', 'data-migration', 'irreversible-destructive', 'shared-core']) {
      expect(body, `risk-class floor missing class ${cls}`).toContain(cls);
    }
    // It reads risk_classes from the ticket and it is a non-discretionary floor (in --escalate).
    expect(body).toContain('risk_classes');
    expect(body).toMatch(/risk-class floor|risk class floor/);
    expect(body).toMatch(/non-discretionary/);
    // In --escalate the floor is dial-independent: fires at every dial level, beats the judgment.
    expect(body).toMatch(/dial-independent|every dial level|at every (dial )?level|regardless of .*dial/);
    // When it pauses (in --escalate), the pause names the class that tripped it.
    expect(body).toMatch(/name.*the class|which class|name the class\(es\)|name the risk class/);
  });

  it('B-516 FLOOR SCOPING: the floor PAUSES only in --escalate; in --unattended/--pause-at it is a RELEASE-BRIEF signal, not a mid-run pause', () => {
    const body = skill.body.toLowerCase();
    // The B-516 lineage is named.
    expect(skill.body).toContain('B-516');
    // The floor pauses ONLY in --escalate.
    expect(body).toMatch(/pauses?.*only in `?--escalate`?|only in `?--escalate`?.*pause|floor.*pauses? a delegated gate only in `?--escalate`?/);
    // In --unattended / --pause-at it does NOT pause mid-run.
    expect(body).toMatch(/does\s*\*?\*?not\*?\*?\s*pause|not.*pause mid-run|won'?t (stop|pause)/);
    expect(body).toMatch(/--unattended|--pause-at/);
    // Instead it is recorded + surfaced on the release brief.
    expect(body).toMatch(/release[- ]brief|release brief signal|surfaced? on the release brief|carried.*release brief/);
    // No exceptions — not even irreversible-destructive gets a mid-run pause in --unattended.
    expect(body).toMatch(/no exceptions/);
    expect(body).toMatch(/not even.*irreversible|even.*irreversible-destructive/);
    // The rationale is encoded: the hard floor (release+verify) already covers irreversibility.
    expect(body).toMatch(/nothing executes irreversibly before release|hard floor.*already.*irreversib|already covers irreversib/);
    // The release-brief signal is computed from the build's changed_paths (path-based, high-precision).
    expect(skill.body).toContain('changed_paths');
    expect(body).toMatch(/path-based|path-derived|high-precision/);
  });

  it('ESCALATE MODE (2c): --escalate auto-advances but surfaces gates worth a human opinion; cautious vetoes it', () => {
    const body = skill.body.toLowerCase();
    // The flag exists and is mutually exclusive with the other delegating flags.
    expect(body).toContain('--escalate');
    expect(body).toMatch(/--escalate.*mutually exclusive|mutually exclusive.*--escalate|--pause-at.*--unattended.*--escalate/);
    // It forms a qualitative judgment (no numeric threshold) over the drafted brief.
    expect(body).toMatch(/worth (a |an )?(human )?opinion|worth your (eyes|opinion)/);
    expect(body).toMatch(/qualitative|no numeric threshold|no.*threshold|no score/);
    // Judgment guidance signals are spelled out.
    expect(body).toMatch(/low-confidence|knowledge gap|closely-matched|near-tie|novel|precedent|stale.*knowledge|blast radius/);
    // Routine gate → decide-and-record via the SAME accept path (parity, no new write path).
    expect(body).toMatch(/decide-and-record|no new write path|same .*accept path|same routing/);
    // cautious forbids --escalate (kill-switch), announced.
    expect(body).toMatch(/cautious.*(forbid|veto|ignoring `--escalate`)|--escalate.*(forbid|veto)|vetoes? it/);
    // The floor sits UNDER the judgment: a risk-class hit floors a gate judged routine.
    expect(body).toMatch(/floor.*(under|beneath|beats).*judgment|judged routine.*still surfaced|floor beats judgment/);
  });

  it('PHASE-2B SELECTOR: opt-in per-run delegation via --pause-at / --unattended, never the system\'s call', () => {
    const body = skill.body.toLowerCase();
    // The two opt-in delegation flags exist.
    expect(body).toContain('--unattended');
    expect(body).toContain('--pause-at');
    // Delegation is opt-in per run — it is the human's conscious choice, never the conductor's inference.
    expect(body).toMatch(/opt-in per run|opt-in per-run|per-run delegation|human pass(ed|es) an explicit flag|conscious per-run choice/);
    // An auto-advanced gate synthesizes the human's accept and records the SAME decision a controlled run would.
    expect(body).toMatch(/synthesi[sz]e.*accept|auto-advance/);
    expect(body).toMatch(/same accepted|records? the same|identical to a human accept|parity/);
    // Bad input is an ERROR, never a silent delegation (the contract-1 guard).
    expect(body).toMatch(/mutually exclusive/);
    expect(body).toMatch(/unknown.*gate|misspelled.*gate|error.*never a silent|never a silent delegation/);
  });

  it('HARD FLOOR: release + verify are never auto-advanced, even unattended', () => {
    const body = skill.body;
    expect(body.toLowerCase()).toContain('hard floor');
    // Release and verify always require a human regardless of any flag.
    expect(body.toLowerCase()).toMatch(/release.*verify.*(never|always human|stay human|hard floor)|never auto-resolved/);
    expect(body.toLowerCase()).toMatch(/even .*--unattended|even unattended|always.*human/);
  });

  it('DIAL CEILING: a cautious workspace dial is a kill-switch that forbids all delegation (announced)', () => {
    const body = skill.body.toLowerCase();
    // The conductor reads the resolved workspace agent-trust dial via get_project.
    expect(referencedHarmonyTools(skill.body)).toContain('get_project');
    expect(body).toContain('agent_trust');
    // Cautious = kill-switch: forbids all delegation, run goes controlled, and it is ANNOUNCED (no silent no-op).
    expect(body).toContain('cautious');
    expect(body).toMatch(/kill-switch|forbids? all delegation|forbid.*delegation/);
    expect(body).toMatch(/announce|never silently|never a silent/);
    // The dial can only restrict (it is a ceiling), never expand the per-run flag.
    expect(body).toMatch(/ceiling|restrict-only|only restrict|never.*expand/);
  });

  it('NEVER resolves a brief itself — the human owns the decision at each gate', () => {
    // The conductor delegates resolution to the gate skills; it must not call resolve_brief.
    // The body explicitly states it never does so, but it must also not actually reference the tool
    // as something it calls. Assert the prohibition prose is present AND the tool is described as
    // delegated, not invoked by the conductor.
    expect(skill.body.toLowerCase()).toMatch(/never calls .*resolve_brief|does not (call|resolve)|conductor.*never.*resolve_brief|never.*resolve_brief/);
    expect(skill.body).toContain('resolve_brief'); // it references the concept (to forbid calling it)
  });

  it('is state-driven and resumable — memory lives in the ticket row, not the session', () => {
    const body = skill.body.toLowerCase();
    expect(body).toContain('resumable');
    expect(body).toMatch(/state-driven|ticket row|no state in the session|stateless between pauses/);
    // It re-reads the ticket to reconstitute, and re-running resumes.
    expect(referencedHarmonyTools(skill.body)).toContain('get_task');
    expect(skill.body).toContain('workflow_state');
    expect(skill.body).toContain('awaiting_human_input');
  });

  it('B-545: reads the canonical routing from harmony-shared/gate-routing.md (not a hand-copied map)', () => {
    // The routing FACTS (owning skill per gate, pure/side-effecting, hard floor) live in the shared
    // SSoT and are asserted in shared.test.ts. Here we assert the conductor REFERENCES that doc rather
    // than restating the gate table inline — removing the B-526 drift hazard B-545 targets.
    expect(skill.body).toContain('harmony-shared/gate-routing.md');
    // It reads that table keyed by workflow_state (its projection) and still names the forward path.
    expect(skill.body).toContain('workflow_state');
    for (const state of ['Proposed', 'Clarified', 'Decomposed', 'Designed', 'Planned', 'Built', 'Deployed', 'Verified']) {
      expect(skill.body, `missing forward state ${state}`).toContain(state);
    }
  });

  it('B-545: keeps its conduct-SPECIFIC handling inline (the deliberate divergence from harmony-next is NOT shared)', () => {
    const body = skill.body.toLowerCase();
    // Captured → auto-advance proposing as plumbing (the OPPOSITE of harmony-next's triage-stop).
    expect(skill.body).toContain('proposing');
    expect(body).toMatch(/auto-advance.*proposing|proposing.*plumbing|plumbing, not a pause/);
    // Decomposed split-umbrella → report-and-stop (the B-471/B-506 branch).
    expect(body).toMatch(/report-and-stop|split umbrella|report and stop/);
  });

  it('routes a Stale ticket to the patch author rather than advancing it', () => {
    expect(skill.body).toContain('harmony-stale-patch');
    expect(skill.body.toLowerCase()).toContain('stale');
  });

  it('B-519 REVISE-SCOPE: recognizes a back-up verb at a controlled pause AND surfaces an agent-proposed back-up on iterate — never reverts state itself', () => {
    const body = skill.body.toLowerCase();
    // The lineage is named.
    expect(skill.body).toContain('B-519');
    // It delegates to the revise-scope skill (both the gate-pause verb and the agent-proposed iterate path).
    expect(skill.body).toContain('harmony-revise-scope');
    expect(body).toMatch(/revise-scope|revise scope|back up|back-up/);
    // Gate-pause verb: alongside accept/edit/iterate/defer at the controlled pause.
    // B-1536: the §4 pause-verb paragraph moved to conduct-interactive.md.
    expect(interactive.toLowerCase()).toMatch(/back up.*at this pause|revise-scope.*\/ "?back up"?|alongside accept/);
    // Agent-proposed path: a recommendation the human accepts like any other — conductor never reverts state.
    expect(body).toMatch(/recommend|recommendation/);
    expect(body).toMatch(/conductor never reverts state|never reverts state itself|only a human accept executes/);
  });

  it('auto-advances proposing on a Captured ticket — plumbing, not a pause (B-490 F2)', () => {
    const body = skill.body;
    // Captured must be handled (it is the inbox state freshly-created tickets land in).
    expect(body).toContain('Captured');
    // The conductor advances proposing itself via advance_workflow — it does NOT compose a brief / pause.
    expect(referencedHarmonyTools(body)).toContain('advance_workflow');
    expect(body).toContain('proposing');
    // Scope the assertion to the Captured-handling step so a stray token elsewhere can't satisfy it:
    // the SAME paragraph must tie Captured → proposing → advance_workflow and frame it as no-pause plumbing.
    const capIdx = body.indexOf("workflow_state === 'Captured'");
    expect(capIdx).toBeGreaterThan(-1);
    const seg = body.slice(capIdx, capIdx + 900);
    expect(seg).toContain('proposing');
    expect(seg).toContain('advance_workflow');
    expect(seg.toLowerCase()).toMatch(/no .*pause|not a pause|plumbing/);
    // It must NOT try to file a clarifying brief from Captured (the transition-table gap that broke B-487).
    expect(seg).toContain('clarifying');
  });

  it('handles the null-brief verification-ack-pending umbrella without choking (B-471)', () => {
    const body = skill.body;
    expect(body).toContain('verification-ack-pending');
    expect(body.toLowerCase()).toContain('umbrella');
    expect(body).toContain('umbrella-auto-verify');
    // The verify gate delegates to finish-work, which composes the missing brief.
    expect(body).toContain('finish-work');
  });

  it('terminates on Verified / Parked / Cancelled and pauses everywhere else', () => {
    for (const terminal of ['Verified', 'Parked', 'Cancelled']) {
      expect(skill.body).toContain(terminal);
    }
    expect(skill.body.toLowerCase()).toMatch(/terminal/);
  });

  it('renders the progress overview INLINE — no TodoWrite dependency (F1)', () => {
    // F1: inline rendering is the design. TodoWrite is NOT an allowed tool — the conduct session
    // doesn't reliably have it, and the overview is a read-only derived view that needs no task-list tool.
    expect(skill.frontmatter['allowed-tools']).not.toMatch(/\bTodoWrite\b/);
    // The body must specify inline rendering as the design.
    // B-1536: the progress overview moved to conduct-interactive.md.
    expect(interactive.toLowerCase()).toMatch(/render.*inline|inline.*render|print the checklist inline|inline is the design/);
    expect(interactive.toLowerCase()).toContain('inline');
  });

  it('the progress overview is a DERIVED VIEW from the ticket row, not session-held state', () => {
    // B-1536: this text moved to conduct-interactive.md.
    const body = interactive.toLowerCase();
    // It must be explicitly derived/regenerated from the ticket row, and explicitly NOT session state.
    expect(body).toMatch(/derived view|derive(d)? .*from the ticket row|regenerate.*from .*workflow_state/);
    expect(body).toMatch(/not session.?held state|never session state|not.*session-held/);
    // Regeneration each iteration is the mechanism that keeps it resumable / non-drifting.
    expect(body).toMatch(/regenerate|regenerated/);
    expect(body).toContain('workflow_state');
    // A fresh re-run must reconstruct it identically from the ticket — no carried session memory.
    expect(body).toMatch(/identical|fresh re-?run/);
  });

  it('the progress overview renders the fixed forward path as the checklist', () => {
    // B-1536: this text moved to conduct-interactive.md.
    const body = interactive.toLowerCase();
    for (const phase of ['clarify', 'decompose', 'design', 'plan', 'build', 'release', 'verify']) {
      expect(body, `progress checklist missing phase ${phase}`).toContain(phase);
    }
    // Each item's status is derived from the current state: before = completed, current = in-progress,
    // later = pending.
    expect(body).toMatch(/in_progress|in-progress/);
    expect(body).toMatch(/completed/);
    expect(body).toMatch(/pending/);
  });

  it('the progress overview is rendered at the top of every loop iteration (after the re-read)', () => {
    // B-1536: this text moved to conduct-interactive.md.
    const body = interactive.toLowerCase();
    // It is tied to the get_task re-read at the top of the loop, on every iteration.
    expect(body).toMatch(/every iteration|each iteration/);
    expect(body).toMatch(/after the .*get_task|after the .*re-read|right after the .*re-read/);
  });

  it('B-485 AUTO-PICKUP: at a controlled pause the live session can bounded-poll get_task and consume a browser resolution', () => {
    // B-1536: this text moved to conduct-interactive.md.
    const body = interactive.toLowerCase();
    // The phase is named in the lineage.
    expect(interactive).toContain('B-485');
    expect(body).toContain('auto-pickup');
    // It is a session-scoped poll-with-backoff (locked param D4). B-532 REFINED D4: a session-/window-scoped
    // background poll that DIES WITH THE SESSION is now permitted (the bundled dist/bin/poll.js, launched via
    // Bash(run_in_background)); a PERSISTENT / cross-session daemon is still excluded (v2). The guarantee the
    // test pins: session-scoped is OK, the watch dies with the session, and a cross-session daemon stays out.
    expect(body).toMatch(/session-held|session-scoped/);
    expect(body).toMatch(/dies with the session/);
    expect(body).toMatch(/persistent\s*\/?\s*cross-session daemon|cross-session daemon|persistent.*daemon.*v2|persistent.*daemon.*still/);
    expect(body).toMatch(/poll|polling/);
    expect(body).toMatch(/backoff/);
    // It polls get_task (the cheap detector) and reads the resolution.
    expect(referencedHarmonyTools(interactive)).toContain('get_task');
    // On poll-window expiry it degrades to today's persist-and-resume (the no-session degradation).
    expect(body).toMatch(/poll-window expiry|window expir|watch window/);
    expect(body).toMatch(/no-session degradation|persists?.*on the ticket row|next .*run/);
  });

  it("B-485 ORTHOGONALITY: auto-pickup consumes the human's ACTUAL command and never synthesizes a decision", () => {
    // B-1536: this text moved to conduct-interactive.md.
    const body = interactive.toLowerCase();
    // Auto-pickup only changes WHERE the human answers (browser) — it does not delegate or decide.
    expect(body).toMatch(/orthogonal/);
    expect(body).toMatch(/actual.*command|actual.*resolution|human.*actual|actual.*browser/);
    expect(body).toMatch(/never makes a decision the human did ?n'?t make|does not.*synthesize|never.*synthesize/);
    // The two detectable browser outcomes: a state-advance (accept/defer) and a pending_resolution (reshape).
    expect(body).toContain('pending_resolution');
    expect(body).toMatch(/state advanced|state-advance|advanced/);
  });

  it('B-485 RESHAPE: a browser reshape runs the LLM iterate (re-compose in place, iteration+1, ball back to the human)', () => {
    const body = skill.body.toLowerCase();
    // The reshape marker shape + the iterate run.
    expect(body).toContain('iterate');
    expect(body).toMatch(/reshape/);
    // The LLM iterate re-composes the brief; the conductor references compose_brief as the gate skill's path.
    expect(skill.body).toContain('compose_brief');
    expect(body).toMatch(/iteration\s*\+?\s*1|iteration\+1|bumps?.*iteration|iteration.*\+/);
    // After the re-compose the ball returns to the human (awaiting_human_input=true ⇒ 'Needs human').
    expect(skill.body).toContain('awaiting_human_input');
    expect(body).toMatch(/needs human/);
    // The marker is cleared so it is not re-consumed.
    expect(body).toMatch(/clear.*pending_resolution|pending_resolution.*clear|not.*re-consumed/);
  });

  it('B-485 HARD FLOOR (AC7): release/verify are consumed ONLY from a human browser resolution, never synthesized; side effects run in-session', () => {
    const body = skill.body.toLowerCase();
    // Even with auto-pickup, release/verify are never conductor-synthesized.
    expect(body).toMatch(/release\/verify|release.*verify/);
    expect(body).toMatch(/only.*human-submitted|human-submitted.*resolution|human browser-accept|human is the one accepting|human .*the one accepting/);
    expect(body).toMatch(/never.*conductor-synthesi[sz]ed|never.*synthesi[sz]e/);
    // A human's browser-accept of a side-effecting gate triggers its side effect in the running session via finish-work.
    expect(skill.body).toContain('finish-work');
    expect(body).toMatch(/in.?session|running session/);
    expect(body).toMatch(/merge \+ deploy|merge\+deploy|merge and deploy/);
  });

  it("B-461 DISCUSS VERB: 'discuss <remark>' joins the controlled-pause verb set and routes to the owning gate skill; brief resolution suspends while a discussion is open", () => {
    const body = skill.body;
    const lower = body.toLowerCase();
    // The lineage is named.
    expect(body).toContain('B-461');
    // The verb joins the §4 enumeration alongside accept/defer/edit/iterate (both prose spots share
    // the slash-list shape; pin the phrase, not a location).
    expect(lower).toMatch(/accept\/defer\/edit\/iterate\/`?discuss/);
    expect(body).toMatch(/discuss\s+<remark>/);
    // Routing: the conductor delegates to the OWNING gate skill to open the exchange, per the ONE
    // canonical home (consumed by reference, never restated).
    expect(lower).toMatch(/owning gate skill/);
    expect(body).toContain('harmony-shared/elicitation-engine.md');
    // B-1536: the line-unwrapped citation lives in the moved browser-watch paragraph.
    expect(interactive).toMatch(/The discuss trigger/);
    // While a discussion is open, brief resolution is suspended — the escapes are offered instead.
    expect(lower).toMatch(/brief resolution is suspended/);
    expect(lower).toMatch(/force-quit/);
    expect(lower).toMatch(/\bcancel\b/);
  });

  it('B-461 CONSUME CASES: §4c classifies BOTH discuss-requested and discussion-cancelled (pinned on the trigger names + semantics, never case numbers)', () => {
    // B-1536: the poll-exit cases moved to conduct-interactive.md §4c.
    const body = interactive;
    // discuss-requested: the discuss marker is present → route to the owning gate skill to open the
    // exchange and file round 1 (which consumes the marker). Scope the assertions to the consume-case
    // paragraph (its bolded heading) so a stray token elsewhere can't satisfy them.
    const dr = body.indexOf('**`discuss-requested`');
    expect(dr, 'missing the discuss-requested consume case').toBeGreaterThan(-1);
    const drSeg = body.slice(dr, dr + 900).toLowerCase();
    expect(drSeg).toMatch(/command: 'discuss'/);
    expect(drSeg).toMatch(/owning gate skill/);
    expect(drSeg).toMatch(/open the discussion exchange|open the exchange/);
    expect(drSeg).toMatch(/file round 1/);
    expect(drSeg).toMatch(/consumes the marker|clears `?pending_resolution`?/);
    // discussion-cancelled: a mechanical cancel restored the brief — the ONE exit that fires WITHOUT
    // the flag's true→false transition; consume = re-read, resume the pause on the untouched brief,
    // re-arm the watch.
    const dc = body.indexOf('**`discussion-cancelled`');
    expect(dc, 'missing the discussion-cancelled consume case').toBeGreaterThan(-1);
    const dcSeg = body.slice(dc, dc + 900).toLowerCase();
    expect(dcSeg).toMatch(/without the flag|true→false/);
    expect(dcSeg).toMatch(/re-read/);
    expect(dcSeg).toMatch(/untouched brief/);
    expect(dcSeg).toMatch(/re-arm the watch/);
  });

  it('B-1204 CONSUME CASE: §4c classifies edited-in-tool after discuss-requested, routes to the owning design gate reconcile path, and keeps it out of the reshape case', () => {
    // B-1536: the poll-exit cases moved to conduct-interactive.md §4c.
    const body = interactive;
    const dr = body.indexOf('**`discuss-requested`');
    const ei = body.indexOf('**`edited-in-tool`');
    expect(ei, 'missing the edited-in-tool consume case').toBeGreaterThan(dr);
    const seg = body.slice(ei, ei + 1200).toLowerCase();
    expect(seg).toMatch(/command: 'edited-in-tool'/);
    expect(seg).toMatch(/before the reshape fallback/);
    expect(seg).toMatch(/owning design gate/);
    expect(seg).toMatch(/reconcile/);
    expect(seg).toMatch(/re-arms the watch/);
    // the reshape case names the new value as NOT a reshape, and the watch description lists the trigger.
    expect(body).toMatch(/`'edited-in-tool'` is NOT a reshape/);
    expect(body).toMatch(/an `edited-in-tool` request \(B-1204\)/);
  });

  it('B-693 ONE-SHOT: --one-shot exits at EVERY human pause without arming the watch — ONE guard at the sole spawn site, hard-floor pauses included; the ticket row is the worker exit contract', () => {
    const body = skill.body;
    // The flag is documented as ORTHOGONAL to the mode selector — not a fifth mode; identical gate
    // behaviour: it changes what happens AT a pause, never WHICH gates pause.
    expect(body).toContain('--one-shot');
    expect(body).toMatch(/NOT a fifth mode/i);
    expect(body).toMatch(/identical gate behaviour/i);
    expect(body).toMatch(/what happens \*\*AT\*\*[\s\S]*?never \*\*WHICH\*\* gates pause/);
    // Misspelling strictness matches the mode flags: never a silent ignore.
    expect(body).toMatch(/--oneshot/);
    // THE GUARD: checked FIRST at the sole poll.js spawn site. Scope assertions to the guard's own
    // paragraph so a stray token elsewhere can't satisfy them.
    const g = body.indexOf('THE ONE-SHOT GUARD');
    expect(g, 'missing the one-shot guard at the spawn site').toBeGreaterThan(-1);
    const gSeg = body.slice(g, g + 1200);
    expect(gSeg).toMatch(/checked FIRST/);
    expect(gSeg).toMatch(/sole spawn site|ONLY place poll\.js is ever spawned/);
    expect(gSeg).toMatch(/do \*\*NOT\*\* arm/);
    expect(gSeg).toMatch(/no `pkill`, no spawn/);
    expect(gSeg).toMatch(/END THE RUN/);
    // The load-bearing coverage: a forward-gate-only reading is wrong — the HARD-FLOOR pauses
    // (release/verify), stale, and elicitation are all named inside the guard itself.
    expect(gSeg).toMatch(/release[\s\S]*?verify[\s\S]*?hard-floor/);
    expect(gSeg).toMatch(/stale/);
    expect(gSeg).toMatch(/elicitation/);
    expect(gSeg).toMatch(/physically cannot[\s\S]*?arm/);
    // THE EXIT CONTRACT: the row IS the contract; four shapes; torn pause = dirty (B-498 family).
    const c = body.indexOf('### The one-shot exit contract');
    expect(c, 'missing the one-shot exit contract subsection').toBeGreaterThan(-1);
    const cSeg = body.slice(c, c + 2400);
    expect(cSeg).toMatch(/ticket row IS the contract/);
    expect(cSeg).toMatch(/Clean human pause/);
    expect(cSeg).toMatch(/Terminal/);
    expect(cSeg).toMatch(/report-and-stop/);
    expect(cSeg).toMatch(/must NOT[\s\S]*?dirty/);
    expect(cSeg).toMatch(/TORN pause/);
    expect(cSeg).toMatch(/advanced but no composed brief/);
    expect(cSeg).toContain('B-498');
    // The behavioural proof is stated: no watch process after a one-shot exit (the AC2 live check).
    expect(cSeg).toMatch(/pgrep/);
    expect(cSeg).toMatch(/no background watch process/);
    // The interactive default is untouched: B-500's auto-watch-default language survives the edit.
    // B-1536: the auto-watch-default language moved to conduct-interactive.md §4c.
    expect(interactive).toMatch(/Auto-watch is the default/);
  });

  it('classifies DESIGN as side-effecting, not pure, at BOTH the synthesize and consume sites (B-747)', () => {
    const body = skill.body; // raw: these assertions are case-sensitive
    // B-648 moved the product track's acceptance-criteria writes into its accept but left design listed
    // as a "pure gate", so a caller that resolved inline dropped them. Both sites must now delegate.
    expect(body).toMatch(/Side-effecting DESIGN/);
    // The §4b pure list must no longer name design...
    expect(body).not.toMatch(/\*\*Pure gates\*\* — design/);
    // ...and neither must §4c case 1's consume branch.
    expect(body).not.toMatch(/\*\*Pure gate\*\* \(design sub-tracks/);
    // Both branches route to the owning gate skill rather than resolving inline.
    expect(body).toContain('harmony-design-decide');
  });

  it('consumes an outstanding side effect on LEG START, not only inside a live watch (B-747)', () => {
    const body = skill.body; // raw: AC-FILING-PASS is case-sensitive
    // A daemon leg exits at its pause; the human resolves in the browser with nothing watching; the next
    // leg starts at step 1. Without a leg-start consume nothing ever runs the deferred side effect.
    expect(body).toMatch(/leg-start consume/);
    expect(body).toMatch(/AC-FILING-PASS/);
    // It reuses B-744's filing-pass predicate rather than minting a second marker that could disagree.
    const tools = referencedHarmonyTools(body);
    expect(tools).toContain('list_ticket_knowledge');
    expect(tools).toContain('list_comments');
    // It is plumbing: no brief, no pause, no mode/floor interaction.
    expect(body).toMatch(/advances no state, composes no brief/);
  });
  it('B-744 rework: leg-start consume keys the filing-pass lookup on the clarification brief_resolved id, never the decision id', () => {
    const body = skill.body;
    expect(body).toMatch(/resolved\.metadata\.brief_id/);
    expect(body).not.toMatch(/clarification\.decision_id/);
    const tools = referencedHarmonyTools(body);
    expect(tools).toContain('list_activity');
  });

  it("§1c's consumed branch writes AC-FILING-PASS for a clarification-draft consume, keyed on the surfaced brief_id, including a zero count (B-888)", () => {
    const body = skill.body; // raw: AC-FILING-PASS is case-sensitive
    // Scope assertions to the `1c.` section only — a stray AC-FILING-PASS mention elsewhere (e.g. 1b's
    // own doc comment) must not satisfy this test.
    const c1Idx = body.indexOf('1c. **On EVERY leg pickup');
    const c1dIdx = body.indexOf('1d. **On EVERY iteration');
    expect(c1Idx, 'missing §1c').toBeGreaterThan(-1);
    expect(c1dIdx, 'missing §1d').toBeGreaterThan(c1Idx);
    const seg = body.slice(c1Idx, c1dIdx);
    // Scoped further to the `consumed` branch bullet within §1c.
    const consumedIdx = seg.indexOf('**`consumed`**');
    const unrecognizedIdx = seg.indexOf('**`payload-unrecognized`**');
    expect(consumedIdx, 'missing the consumed branch bullet').toBeGreaterThan(-1);
    expect(unrecognizedIdx, 'missing the payload-unrecognized branch bullet').toBeGreaterThan(consumedIdx);
    const consumedSeg = seg.slice(consumedIdx, unrecognizedIdx);
    // The marker write, inside the consumed branch specifically.
    expect(consumedSeg).toMatch(/AC-FILING-PASS/);
    expect(consumedSeg).toMatch(/add_comment/);
    // Gated on the just-settled reason being clarification-draft.
    expect(consumedSeg).toMatch(/reason === 'clarification-draft'/);
    // The filed count comes from by_write_kind.acceptance_criterion ?? 0 — never re-derived.
    expect(consumedSeg).toMatch(/by_write_kind\.acceptance_criterion \?\? 0/);
    // Written unconditionally, including a zero count — the original B-744 failure mode.
    expect(consumedSeg).toMatch(/unconditionally/);
    expect(consumedSeg).toMatch(/filed count is `0`|zero count/);
    // B-888 named as the ticket this closes.
    expect(consumedSeg).toContain('B-888');
    // No list_activity round-trip needed here (unlike 1b and design-decide §2b).
    expect(consumedSeg).toMatch(/no `list_activity`\s+lookup needed/);
    const tools = referencedHarmonyTools(consumedSeg);
    expect(tools).toContain('add_comment');
  });

  it('B-743: delivers the operator note as a scoped comment AFTER the Captured->Proposed auto-advance (step 4) and BEFORE the next forward gate drafts its brief (step 6)', () => {
    const body = skill.body;
    const step4Idx = body.indexOf("4. **If `workflow_state === 'Captured'`");
    const step4aIdx = body.indexOf('4a. **Deliver the run\'s operator note');
    const step5Idx = body.indexOf("5. **If `workflow_state === 'Decomposed'`");
    const step6Idx = body.indexOf('6. **Otherwise, determine the next forward activity');
    expect(step4Idx).toBeGreaterThan(-1);
    expect(step4aIdx).toBeGreaterThan(step4Idx);
    expect(step5Idx).toBeGreaterThan(step4aIdx);
    expect(step6Idx).toBeGreaterThan(step5Idx);
    // Explicitly documents that delivery happens POST-auto-advance: a Captured ticket's note posts
    // at Proposed, never at Captured itself.
    expect(body).toMatch(/never at `Captured` itself/);
  });

  it('B-743: operator note delivery is scoped to (conduction_id, workflow_state), sourced from get_project\'s environment block — never a direct Bash env read (this skill carries no GENERAL Bash in allowed-tools, only B-772 round 2\'s narrow Bash(node *) grant)', () => {
    const body = skill.body;
    expect(body).toMatch(/environment\.conduction_id/);
    expect(body).toMatch(/environment\.operator_note/);
    expect(body).toMatch(/OPERATOR-NOTE-DELIVERED conduction_id=.*workflow_state=/);
    // B-772 round 2 added a NARROW `Bash(node *)` grant for the model-switch loop's CLI accessor
    // (step 1d) — a bare, UNSCOPED `Bash` token must still never appear (that would defeat this
    // skill's own MCP-tool-boundary-only containment, see step 1b's doc comment on the same point).
    const allowedTools = skill.frontmatter['allowed-tools'] as string;
    // Bash(...) entries carry an internal space (e.g. "Bash(node *)"), so a naive whitespace split
    // would misparse them — match directly against the raw string instead.
    expect(allowedTools).not.toMatch(/(^|\s)Bash(\s|$)/); // no BARE/unscoped Bash token
    expect(allowedTools).toMatch(/Bash\(node \*\)/); // the one narrow grant IS present
    const tools = referencedHarmonyTools(body);
    expect(tools).toContain('list_comments');
    expect(tools).toContain('add_comment');
    expect(tools).toContain('get_project');
  });

  it('B-743: documents the two-part live-instruction scope check (conduction_id AND workflow_state, both required) generalized for any gate skill reading comments', () => {
    const body = skill.body;
    expect(body).toMatch(/two-part scope check/);
    expect(body).toMatch(/BOTH halves/);
    expect(body).toMatch(/stale note|misread/);
  });

  it('B-743: redelivery is safe by construction — a leg that dies before the marker exists leaves no marker, and the next leg delivers exactly once', () => {
    const body = skill.body;
    expect(body).toMatch(/[Rr]edelivery is safe by construction/);
    expect(body).toMatch(/leaves NO marker/);
    expect(body).toMatch(/exactly once/);
  });
});

// B-870: the four prose rules that create the sanctioned alternatives to a silent turn-end, plus the
// breadcrumb that arms the mechanical gate. These are prose-pinned deliberately — the mechanism is
// tested in src/hooks/, and these assert the DOCTRINE the mechanism enforces is actually written down.
describe('harmony-conduct: the turn-end gate and its sanctioned alternatives (B-870)', () => {
  const skill = readSkill('harmony-conduct');

  it('leg start writes a conduct-session breadcrumb under ~/.harmony, keyed by session id', () => {
    const body = skill.body;
    expect(body).toMatch(/conduct-sessions/);
    expect(body).toMatch(/\$\{HARMONY_HOME:-\$HOME\/\.harmony\}/);
    expect(body).toContain('conduct breadcrumb');
    expect(body).toContain('--session-id "<session_id>"');
    expect(body).toContain('--task "<resolved ticket uuid>"');
    expect(body).toContain('--ticket "<visual ticket id>"');
    expect(body).toContain('from its own clock');
  });

  it('the breadcrumb is explicitly NOT .harmony-task.json, and says why', () => {
    const body = skill.body;
    expect(body).toContain('.harmony-task.json');
    expect(body).toMatch(/NOT `\.harmony-task\.json`/);
    // The two reasons: build-gate-only, and a stale copy in cwd can name a different ticket.
    expect(body).toMatch(/build\*{0,2} gate/);
    expect(body).toMatch(/stale copy/);
    expect(body).toMatch(/different ticket/);
  });

  it('a missing breadcrumb is never a blocker — the gate is a backstop, not a precondition', () => {
    expect(skill.body).toMatch(/If you cannot write it, continue anyway/);
  });

  it("SEAM RULE: the pause happens ON a composed brief or a filed round, never in the gap before it", () => {
    const body = skill.body;
    expect(body).toMatch(/seam rule/i);
    expect(body).toMatch(/seam, not a pause point/);
    // "want me to draft it?" is named as the bug it is.
    expect(body).toMatch(/want me to draft/i);
    expect(body).toMatch(/bugs?,\s*\n?not politeness/i);
    // And the remedy: draft it, compose it, arm the watch, pause on the decision.
    expect(body).toMatch(/Draft it,\s*\n?compose it, arm the watch/);
  });

  it('SEAM RULE at the hard floor: release/verify waits happen on a composed brief, not a bare verb-wait', () => {
    const body = skill.body;
    expect(body).toMatch(/The same rule at the release and verify hard floor/);
    expect(body).toMatch(/does not\s*\n?license a bare verb-wait/);
    expect(body).toMatch(/release-decision-pending/);
    expect(body).toMatch(/verification-ack-pending/);
    expect(body).toMatch(/A hard floor is a pause on a composed brief, never an absence of one/);
  });

  it('a milestone/finding comment mid-build never ends the turn — post it and continue in the same turn', () => {
    const body = skill.body;
    expect(body).toMatch(/milestone or finding comment mid-build is not a stopping point/i);
    expect(body).toMatch(/progress\s*\n?write, not a pause/);
    expect(body).toMatch(/continue in the same turn/i);
    expect(body).toMatch(/does not set\s*\n?`awaiting_human_input`/);
  });

  it('AskUserQuestion is flatly banned as a pause vehicle in a ticket-driving session, with the three reasons', () => {
    const body = skill.body;
    expect(body).toContain('AskUserQuestion');
    expect(body).toMatch(/never a pause vehicle/i);
    expect(body).toMatch(/Flat ban/i);
    // The three reasons it is unusable here.
    expect(body).toMatch(/board never sees it/i);
    expect(body).toMatch(/conductor worker\s*\n?cannot render it/);
    expect(body).toMatch(/no rounds history/i);
    // Not a blanket ban on the tool — only inside ticket-driving sessions.
    expect(body).toMatch(/Outside ticket-driving sessions/);
  });

  it('the gate is described as mechanical, bounded, fail-open, and human-overridable', () => {
    const body = skill.body;
    expect(body).toMatch(/`Stop` hook/);
    expect(body).toMatch(/hooks\/stop-gate\.sh/);
    expect(body).toMatch(/isCleanRowShape/);
    expect(body).toMatch(/at most \*\*twice\*\*|at most twice/);
    expect(body).toMatch(/fails open|\*\*fails open\*\*/i);
    expect(body).toContain('HARMONY_STOP_GATE_OFF');
    expect(body).toMatch(/absent from every\s*\n?conductor\/container profile/);
  });

  it('the four shapes that let a turn end are listed, and match the shared predicate', () => {
    const body = skill.body;
    expect(body).toMatch(/awaiting_human_input`?: `?true/);
    for (const state of ['Verified', 'Cancelled', 'Parked']) expect(body).toContain(state);
    expect(body).toMatch(/`Decomposed` with ≥1 non-archived child/);
    expect(body).toMatch(/no breadcrumb at all/);
  });

  // ---------------------------------------------------------------------------
  // B-964 — revived-from-Parked PR/branch liveness (the B-703 pattern)
  // ---------------------------------------------------------------------------

  it('B-964: a just-revived Parked ticket arriving at Built/Deployed gets a PR/branch liveness check before being trusted', () => {
    const body = skill.body;
    // Named: the revive is explicit/human-authorized, never the conductor's own inference.
    expect(body).toMatch(/unpark: true/);
    expect(body).toMatch(/never by the conduct loop itself/i);
    // The liveness check itself: build_pr, and the gh invocation (or its equivalent).
    expect(body).toMatch(/field_values\.build_pr/);
    expect(body).toMatch(/gh pr view/);
    expect(body).toMatch(/state,mergeable/);
    // The backflow on a closed/conflicted PR reuses the SAME B-762 mechanism/terminology as
    // harmony-revise-scope's `--to build` case — not a new, parallel back-up path.
    expect(body).toMatch(/revising-building/);
    expect(body).toMatch(/reopenToGate/);
    expect(body).toMatch(/--to build/);
    expect(body).toMatch(/B-762/);
  });
});

// ---------------------------------------------------------------------------
// B-1021 — §4c case 2's LIGHT-amendment update_knowledge_entry stamps agent-on-behalf:human-in-browser
// ---------------------------------------------------------------------------

describe('harmony-conduct §4c LIGHT-amendment provenance (B-1021)', () => {
  const skill = readSkill('harmony-conduct');

  it('the LIGHT-amendment update_knowledge_entry call stamps agent-on-behalf:human-in-browser', () => {
    const body = skill.body;
    const idx = body.indexOf('LIGHT amendment');
    expect(idx).toBeGreaterThan(-1);
    const segment = body.slice(idx, idx + 800);
    expect(segment).toContain('mcp__harmony__update_knowledge_entry');
    expect(segment).toContain('agent-on-behalf:human-in-browser');
  });

  it('explains WHY it is always human-in-browser here (this path only ever fires from a browser-submitted accept-with-remark)', () => {
    const body = skill.body;
    const idx = body.indexOf('LIGHT amendment');
    const segment = body.slice(idx, idx + 800);
    expect(segment.toLowerCase()).toMatch(/browser-submitted accept-with-remark/);
    expect(segment.toLowerCase()).toMatch(/no other route/);
  });
});
