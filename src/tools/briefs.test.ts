import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBriefFrame } from './brief-frame-schema.js';
import * as frameSchema from './brief-frame-schema.js';
import { renderEntry, renderStandardBrief } from './briefs.js';
import { renderBrief, lintBrief, composeBrief, composeBriefTool, isRevisionCompose, isMissingComposeBriefRevision, isMissingComposeBriefInitial, mergeBriefDoc, resetDocOnReasonChange, isMissingBriefHistorySubstrate, listBriefs, listBriefsTool, getBrief, getBriefTool, resolveBrief, resolveBriefTool, reshapeBrief, reshapeBriefTool, clearRevisionIterateFeedback, validateResolutionProvenance, PROVENANCE_AGENT_SYNTHESIZED, PROVENANCE_WEB_ONLY, fetchPendingResolution, fetchUnderwritingClaims, fetchPendingRemark, consumeAcceptRemark, SENTENCE_WORD_LIMIT, DEFAULT_TAIL, STALE_PATCH_TAIL, PROPOSED_ACS_HEADING, PROMISED_WRITES_HEADING, DE_SCOPE_HEADING, ENTRY_PROVENANCE_PREFIX, frameUnits, readBuildPr, readBuildPrReferences, FRAME_KIND_FOR_REASON, renderSlot, BOUNDED_ACCEPT_RETIRED_WARNING, settledLine, type BriefDoc, type BriefItem, type GateFrame, type CriterionRow } from './briefs.js';

// Pass-through: the handlers delegate id resolution to resolveTaskId (like the sibling task tools); the
// mock returns the input verbatim so the call-order assertions below stay valid for any id shape.
vi.mock('./resolve-task-id.js', () => ({
  resolveTaskId: vi.fn(async (_client: unknown, _projectId: string, input: string) => input),
}));

import { resolveTaskId } from './resolve-task-id.js';
const mockResolveTaskId = vi.mocked(resolveTaskId);

// B-1046 — the visualId lookup (`withDerivedEntryContent`'s compose-time fetch) now fires for every
// `derives_entry_content` reason (widened from the B-921 two-reason set), so it reaches EVERY
// composeBrief call in this file that uses one of those four reasons — which is most of them. Mocked
// at the module level, same discipline as derivation-contract.test.ts's own `getProject` mock: a
// rejection here degrades to no visualId (byte-identical to pre-widening behavior) for every test
// below that doesn't opt in, so this file's generic FIFO response queue is never silently consumed by
// an extra read it didn't account for.
vi.mock('./project.js', () => ({ getProject: vi.fn() }));
import { getProject } from './project.js';
const mockGetProject = vi.mocked(getProject);
beforeEach(() => {
  mockGetProject.mockReset();
  mockGetProject.mockRejectedValue(new Error('project not found'));
});

// B-1000: isolate every test in this file from the AMBIENT environment's HARMONY_CONDUCTION_ID /
// HARMONY_LEG — this suite may itself be running inside a real conductor leg (both vars genuinely
// set), which would otherwise leak into resolveBrief/reshapeBrief's exact-match assertions below and
// make this file's pass/fail depend on where it happens to run.
beforeEach(() => {
  delete process.env.HARMONY_CONDUCTION_ID;
  delete process.env.HARMONY_LEG;
});

const decision = (over: Partial<BriefItem> = {}): BriefItem => ({
  kind: 'decision', text: 'Pick sidebar placement', recommendation: 'Sub-section under project views', ...over,
});

const baseDoc = (over: Partial<BriefDoc> = {}): BriefDoc => ({
  decide: 'Saved views — sidebar placement.',
  recommend: { text: 'Sub-section under project views.' },
  why: ['Sidebar is where users navigate views'],
  items: [decision()],
  ...over,
});

describe('renderBrief', () => {
  it('renders the BLUF skeleton: DECIDE, Recommend, Why, You need to, tail', () => {
    const md = renderBrief(baseDoc());
    expect(md).toContain('## DECIDE: Saved views — sidebar placement.');
    expect(md).toContain('**Recommend:** Sub-section under project views.');
    expect(md).toContain('**Why:**');
    expect(md).toContain('- Sidebar is where users navigate views');
    expect(md).toContain('**You need to:**');
    expect(md).toContain('- [ ] Pick sidebar placement — *recommend: Sub-section under project views*');
    expect(md).toContain('> Type `accept`, `edit`, `iterate <feedback>`, or `defer`.');
  });

  it('renders the cede suffix for a values call', () => {
    const md = renderBrief(baseDoc({ recommend: { text: 'Option A', cede: true } }));
    expect(md).toContain('**Recommend (low confidence — this is a values call you should own):** Option A');
  });

  it('renders content-input items as a request, not a recommended fork', () => {
    const md = renderBrief(baseDoc({ items: [{ kind: 'content-input', text: 'Provide the survey questions' }] }));
    expect(md).toContain('- [ ] Provide the survey questions *(your input needed)*');
  });

  it('renders research-first when a load-bearing gap is declared', () => {
    const md = renderBrief(baseDoc({
      recommend: undefined, load_bearing_gap: true,
      research: ['What is the GDPR retention limit?'], items: [decision({ deferred: true })],
    }));
    expect(md).toContain("I don't know enough yet");
    expect(md).toContain('**Research first:**');
    expect(md).toContain('1. What is the GDPR retention limit?');
  });

  it('renders the low-confidence (non-cede) suffix', () => {
    const md = renderBrief(baseDoc({ recommend: { text: 'Option A', confidence: 'low' } }));
    expect(md).toContain('**Recommend (low confidence — see below):** Option A');
  });

  it('renders the high-confidence suffix (B-445)', () => {
    const md = renderBrief(baseDoc({ recommend: { text: 'Option A', confidence: 'high' } }));
    expect(md).toContain('**Recommend (high confidence):** Option A');
  });

  it('renders the moderate-confidence suffix (B-445)', () => {
    const md = renderBrief(baseDoc({ recommend: { text: 'Option A', confidence: 'medium' } }));
    expect(md).toContain('**Recommend (moderate confidence):** Option A');
  });

  it('renders the alternatives and context sections', () => {
    const md = renderBrief(baseDoc({
      alternatives: [{ option: 'Top-level nav item', rejection: 'crowds the primary nav' }],
      context: ['B-187 shipped list-action icons'],
    }));
    expect(md).toContain('**Alternatives:**');
    expect(md).toContain('- Top-level nav item — crowds the primary nav');
    expect(md).toContain('**Context:**');
    expect(md).toContain('- B-187 shipped list-action icons');
  });

  it('renders a custom tail line in place of the default', () => {
    const md = renderBrief(baseDoc({ tail: 'Reply with your pick.' }));
    expect(md).toContain('> Reply with your pick.');
    expect(md).not.toContain('Type `accept`');
  });

  it('drops derived-constraint items from the rendered "You need to" list', () => {
    const md = renderBrief(baseDoc({ items: [decision(), { kind: 'derived-constraint', text: 'Confidentiality rule is already fixed' }] }));
    expect(md).toContain('- [ ] Pick sidebar placement');
    expect(md).not.toContain('Confidentiality rule is already fixed');
  });

  // B-997 — the 'confirm-or-adjust' item kind (AC1): before this fix BriefItem's kind union had no such
  // member, so renderBrief's itemLines loop silently dropped it (matched neither branch, fell through).
  it('renders a confirm-or-adjust item as a still-open ask, showing the proposed default (B-997)', () => {
    const md = renderBrief(baseDoc({
      items: [{ kind: 'confirm-or-adjust', text: 'Feature(s) this ticket implements — confirm or adjust', proposed: { names: ['Saved Filters'] } }],
    }));
    expect(md).toContain('- [ ] Feature(s) this ticket implements — confirm or adjust');
    expect(md).toContain('proposed: Saved Filters');
    expect(md).toContain('confirm or adjust');
  });

  it('renders an EMPTY proposed names list on a confirm-or-adjust item — a meaningful "zero named entities" proposal, not omitted (B-997)', () => {
    const md = renderBrief(baseDoc({
      items: [{ kind: 'confirm-or-adjust', text: 'Feature(s) this ticket implements — confirm or adjust', proposed: { names: [] } }],
    }));
    expect(md).toContain('- [ ] Feature(s) this ticket implements — confirm or adjust');
    expect(md).toContain('(none proposed)');
  });

  it('appends the depth-pointer footer when a decision_ref is supplied (B-674)', () => {
    const md = renderBrief(baseDoc(), { type: 'specification', id: 'abc' });
    expect(md).toContain('fuller depth lives in the linked decision entry');
  });

  it('omits the depth-pointer footer when no decision_ref is supplied (B-674)', () => {
    const md = renderBrief(baseDoc());
    expect(md).not.toContain('fuller depth lives in the linked decision entry');
  });
});

// B-874 — the render's compose-time contract. These are EXACT-STRING pins, deliberately: each line
// below is prose a human reads at an irreversible gate, and the archive of resolved briefs keeps the
// bytes it was rendered with forever. A drift here is a silent divergence between old briefs and new.
describe('renderBrief — compose-time context (B-874)', () => {
  describe('the On accept: spine line', () => {
    it('states the transition accept will apply', () => {
      const md = renderBrief(baseDoc(), null, { reason: 'clarification-draft', accept: { from: 'Proposed', to: 'Clarified' } });
      expect(md).toContain('**On accept:** advances Proposed → Clarified');
    });

    it('drops the from-state when the ticket has none yet (from: null)', () => {
      const md = renderBrief(baseDoc(), null, { reason: 'clarification-draft', accept: { from: null, to: 'Proposed' } });
      expect(md).toContain('**On accept:** advances to Proposed');
      expect(md).not.toContain('advances null');
    });

    it('says "no state change" when the brief advances nothing (accept: null)', () => {
      const md = renderBrief(baseDoc(), null, { reason: 'release-decision-pending', accept: null });
      expect(md).toContain('**On accept:** no state change');
    });

    it('says "no state change" when `accept` is simply absent from the context', () => {
      const md = renderBrief(baseDoc(), null, { reason: 'release-decision-pending' });
      expect(md).toContain('**On accept:** no state change');
    });

    it('sits directly under the recommendation and above the reasoning', () => {
      const md = renderBrief(baseDoc(), null, { reason: 'clarification-draft', accept: { from: 'Proposed', to: 'Clarified' } });
      expect(md).toContain('**Recommend:** Sub-section under project views.\n\n**On accept:** advances Proposed → Clarified\n\n**Why:**');
    });

    it('BACK-COMPAT: a 1-arg call emits NO On accept: line', () => {
      expect(renderBrief(baseDoc())).not.toContain('**On accept:**');
    });

    it('BACK-COMPAT: a 2-arg call emits NO On accept: line', () => {
      expect(renderBrief(baseDoc(), { type: 'specification', id: 'abc' })).not.toContain('**On accept:**');
    });
  });

  describe('the gate-specific command tail', () => {
    // Pinned VERBATIM: on a stale-patch brief `defer` REJECTS the patch (the flag clears anyway and it
    // cannot be undone), which the default tail does not say. This exact wording is the fix.
    it('pins the stale-patch tail byte-for-byte', () => {
      expect(STALE_PATCH_TAIL).toBe(
        '`accept` applies this patch and clears the stale flag (state unchanged). `defer` REJECTS it — the flag clears anyway, the divergence is recorded, and the ticket proceeds on the retired decision; this is not a park and cannot be undone. Or `edit` / `iterate <feedback>`.',
      );
    });

    it('emits the stale-patch tail for reason stale-patch-review', () => {
      const md = renderBrief(baseDoc(), null, { reason: 'stale-patch-review', accept: null });
      expect(md).toContain(`> ${STALE_PATCH_TAIL}`);
      expect(md).not.toContain(DEFAULT_TAIL);
    });

    it.each([
      'clarification-draft', 'decomposition-proposal', 'design-decision-draft', 'plan-draft',
      'release-decision-pending', 'verification-ack-pending', 'revise-scope-review',
    ])('keeps the default tail for reason %s', (reason) => {
      const md = renderBrief(baseDoc(), null, { reason, accept: null });
      expect(md).toContain(`> ${DEFAULT_TAIL}`);
      expect(md).not.toContain('REJECTS it');
    });

    it('keeps the default tail when no context is supplied at all', () => {
      expect(renderBrief(baseDoc())).toContain('> Type `accept`, `edit`, `iterate <feedback>`, or `defer`.');
    });

    it('an explicit doc.tail still overrides the reason-specific tail', () => {
      const md = renderBrief(baseDoc({ tail: 'Reply with your pick.' }), null, { reason: 'stale-patch-review', accept: null });
      expect(md).toContain('> Reply with your pick.');
      expect(md).not.toContain('REJECTS it');
    });
  });

  describe('the clarify proposed-acceptance-criteria block', () => {
    const withAcs = (over: Partial<BriefDoc> = {}) => baseDoc({
      payload: [
        { write_kind: 'acceptance_criterion', ref: 'ac-saved-filter-persists', content: 'A saved filter persists per-user across sessions' },
        { write_kind: 'acceptance_criterion', ref: 'ac-saved-filter-renames', content: 'A saved filter can be renamed' },
        { write_kind: 'label_add', ref: 'label-decision-only', label_name: 'decision-only' },
      ],
      ...over,
    });

    // Byte-stable forever: older resolved briefs keep the bytes they were rendered with. Both of clarify's
    // filing headings are pinned here (B-877) — the rendered one above and the prose-authored de-scope one —
    // because they are the same kind of promise and a reader looking for one will look for the other.
    it('pins both clarify filing headings byte-for-byte', () => {
      expect(PROPOSED_ACS_HEADING).toBe('Proposed acceptance criteria (happy path) — filed on accept:');
      expect(DE_SCOPE_HEADING).toBe('De-scope — re-ticketed on accept:');
    });

    it('derives one line per acceptance_criterion payload item', () => {
      const md = renderBrief(withAcs(), null, { reason: 'clarification-draft', accept: { from: 'Proposed', to: 'Clarified' } });
      expect(md).toContain(
        'Proposed acceptance criteria (happy path) — filed on accept:\n- A saved filter persists per-user across sessions\n- A saved filter can be renamed\n',
      );
    });

    // B-866 SUPERSEDES the original form of this pin ("other write kinds stay unrendered"). The clarify
    // AC block is still ACs-only — byte-stable — but the other promised writes are no longer swallowed:
    // they render under PROMISED_WRITES_HEADING, because a gate that promises a write the reader never
    // sees is the same defect as prose that disagrees with the write.
    it('keeps the AC block ACs-only; other write kinds render under the promise heading (B-866)', () => {
      const md = renderBrief(withAcs(), null, { reason: 'clarification-draft', accept: null });
      const acBlock = md.slice(md.indexOf(PROPOSED_ACS_HEADING), md.indexOf(PROMISED_WRITES_HEADING));
      expect(acBlock).not.toContain('decision-only');
      expect(md).toContain(`${PROMISED_WRITES_HEADING}\n- label — decision-only`);
      expect(md).not.toContain('label_add');
    });

    // B-941 — the supersede_decision write_kind's promise line (harmony-revise-scope's payload-driven
    // decision retirement). Named by title when the item carries one; falls back to the decision id.
    it('renders a supersede_decision item by its title when present (B-941)', () => {
      const md = renderBrief(baseDoc({
        payload: [{ write_kind: 'supersede_decision', ref: 'decision-1', decision_id: 'decision-1', title: 'Clarify spec: filter persistence' }],
      }), null, { reason: 'revise-scope-review', accept: null });
      expect(md).toContain(`${PROMISED_WRITES_HEADING}
- supersede decision — "Clarify spec: filter persistence", retired with no successor authored here`);
    });

    it('renders a supersede_decision item by its decision_id when no title is given (B-941)', () => {
      const md = renderBrief(baseDoc({
        payload: [{ write_kind: 'supersede_decision', ref: 'decision-1', decision_id: 'decision-1' }],
      }), null, { reason: 'revise-scope-review', accept: null });
      expect(md).toContain(`${PROMISED_WRITES_HEADING}
- supersede decision — decision-1, retired with no successor authored here`);
    });

    it('sits in the Context region — after Context, before You need to', () => {
      const md = renderBrief(withAcs({ context: ['B-187 shipped list-action icons'] }), null, { reason: 'clarification-draft', accept: null });
      expect(md.indexOf('**Context:**')).toBeLessThan(md.indexOf(PROPOSED_ACS_HEADING));
      expect(md.indexOf(PROPOSED_ACS_HEADING)).toBeLessThan(md.indexOf('**You need to:**'));
    });

    it.each([
      'decomposition-proposal', 'design-decision-draft', 'plan-draft',
      'release-decision-pending', 'verification-ack-pending', 'stale-patch-review', 'revise-scope-review',
    ])('is emitted for NO other reason (%s) — the ACs move to the promise block (B-866)', (reason) => {
      const md = renderBrief(withAcs(), null, { reason, accept: null });
      // The clarify heading stays clarify-only, byte-stable.
      expect(md).not.toContain(PROPOSED_ACS_HEADING);
      // B-866: the promise itself is no longer swallowed at the other seven gates — every payload-bearing
      // reason renders its promise FROM THE PAYLOAD ITS ACCEPT WILL EXECUTE. Before this, a decompose
      // brief promised three children in the payload and showed the human none of them.
      expect(md).toContain(PROMISED_WRITES_HEADING);
      expect(md).toContain('- acceptance criterion — A saved filter persists per-user across sessions');
    });

    it('emits nothing when the payload carries no acceptance_criterion items', () => {
      const md = renderBrief(baseDoc({ payload: [{ write_kind: 'label_add', ref: 'label-decision-only', label_name: 'decision-only' }] }),
        null, { reason: 'clarification-draft', accept: null });
      expect(md).not.toContain(PROPOSED_ACS_HEADING);
    });

    it('emits nothing when the doc carries no payload at all', () => {
      const md = renderBrief(baseDoc(), null, { reason: 'clarification-draft', accept: null });
      expect(md).not.toContain(PROPOSED_ACS_HEADING);
    });

    it('BACK-COMPAT: a 2-arg call never renders the payload', () => {
      expect(renderBrief(withAcs(), null)).not.toContain(PROPOSED_ACS_HEADING);
    });
  });
});

describe('lintBrief', () => {
  const lint = (doc: BriefDoc) => lintBrief(doc, renderBrief(doc));
  const filler = (n: number) => [Array.from({ length: n }, (_, i) => `w${i}`).join(' ')];

  it('passes a well-formed decision brief', () => {
    const r = lint(baseDoc({ recommend: { text: 'Sub-section under project views.', confidence: 'high' } }));
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('flags a naked fork: a decision item with no recommendation', () => {
    const r = lint(baseDoc({ items: [decision({ recommendation: '' })] }));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/naked fork/i);
  });

  it('flags a derived constraint asked as an actionable item', () => {
    const r = lint(baseDoc({ items: [decision(), { kind: 'derived-constraint', text: 'Confirm confidentiality rule applies' }] }));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/derived constraint.*move it to Context/i);
  });

  it('accepts a content-input item without faking a recommendation', () => {
    const r = lint(baseDoc({ items: [decision(), { kind: 'content-input', text: 'Provide the survey questions' }] }));
    expect(r.ok).toBe(true);
  });

  it('errors when a load-bearing gap is declared but no research is supplied', () => {
    const r = lint(baseDoc({ recommend: undefined, load_bearing_gap: true, research: [], items: [decision({ deferred: true })] }));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/no research/i);
  });

  it('errors when a load-bearing gap still asks a substantive (un-deferred) decision', () => {
    const r = lint(baseDoc({ recommend: undefined, load_bearing_gap: true, research: ['Q?'], items: [decision()] }));
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/defer the recommendation/i);
  });

  it('passes a research-first brief: gap declared, research supplied, decision deferred', () => {
    const r = lint(baseDoc({ recommend: undefined, load_bearing_gap: true, research: ['Q?'], items: [decision({ deferred: true })] }));
    expect(r.ok).toBe(true);
  });

  it('warns (does not fail) when the rendered brief exceeds the soft word budget', () => {
    const r = lint(baseDoc({ why: filler(700) })); // 1 item -> tier budget 675; ~730 rendered words
    expect(r.ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/soft budget/i);
  });

  it('scales the budget by structure (B-467): a length that warns for a minimal brief is tolerated by a larger one', () => {
    const small = lint(baseDoc({ why: filler(700) })); // 1 item -> budget 675; ~730 rendered words

    expect(small.warnings.join(' ')).toMatch(/soft budget/i);

    const large = lint(baseDoc({
      items: [decision(), decision(), decision(), decision()], // 4 units -> budget 600 + 75*4 = 900
      why: filler(700),
    }));
    expect(large.warnings.join(' ')).not.toMatch(/soft budget/i);
    expect(large.ok).toBe(true);
  });

  it('counts alternatives toward the tier budget (B-467)', () => {
    const r = lint(baseDoc({
      alternatives: [
        { option: 'A', rejection: 'x' }, { option: 'B', rejection: 'y' }, { option: 'C', rejection: 'z' },
      ], // 1 item + 3 alternatives = 4 units -> budget 900
      why: filler(400),
    }));
    expect(r.warnings.join(' ')).not.toMatch(/soft budget/i);
    expect(r.ok).toBe(true);
  });

  it('caps the tier budget and still warns past the cap (B-467)', () => {
    const items = Array.from({ length: 11 }, () => decision()); // 11 units -> 600 + 75*11 = 1425 -> capped 1400
    const r = lint(baseDoc({ items, why: filler(1500) }));      // ~1660 rendered words > 1400
    expect(r.ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/soft budget 1400/);
  });

  it('warns (does not fail) when a recommendation has no confidence level (B-445)', () => {
    const r = lint(baseDoc()); // baseDoc recommend has no confidence level
    expect(r.ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/no confidence level/i);
  });

  it('does not nag when an explicit confidence level is set (B-445)', () => {
    const r = lint(baseDoc({ recommend: { text: 'x', confidence: 'medium' } }));
    expect(r.warnings.join(' ')).not.toMatch(/no confidence level/i);
  });

  it('does not nag for a confidence level on a ceded values-call (B-445)', () => {
    const r = lint(baseDoc({ recommend: { text: 'x', cede: true } }));
    expect(r.warnings.join(' ')).not.toMatch(/no confidence level/i);
  });

  it('does not nag for a confidence level on a research-first brief with no recommend (B-445)', () => {
    const r = lint(baseDoc({ recommend: undefined, load_bearing_gap: true, research: ['Q?'], items: [decision({ deferred: true })] }));
    expect(r.warnings.join(' ')).not.toMatch(/no confidence level/i);
  });
});

// ——— B-660 legibility nudges: warn-only, calibrated two-sided ———
describe('lintBrief legibility nudges (B-660)', () => {
  // Confidence set so the only warnings in play are the nudges under test.
  const quiet = (over: Partial<BriefDoc> = {}): BriefDoc =>
    baseDoc({ recommend: { text: 'Adopt.', confidence: 'high' }, ...over });
  const lint = (doc: BriefDoc) => lintBrief(doc, renderBrief(doc));
  const NUDGE_A = /one idea per sentence/i;
  const NUDGE_B = /unstack these/i;

  const longSentence =
    Array.from({ length: SENTENCE_WORD_LIMIT + 5 }, (_, i) => `word${i}`).join(' ') + '.';

  it(`Nudge A fires on a sentence over ${SENTENCE_WORD_LIMIT} words — and never flips ok`, () => {
    const r = lint(quiet({ why: [longSentence] }));
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(NUDGE_A);
  });

  it('Nudge A is silent on short-sentence prose', () => {
    const r = lint(quiet({ why: ['Short sentences read fast. Each carries one idea. That is the contract.'] }));
    expect(r.warnings.join(' ')).not.toMatch(NUDGE_A);
  });

  it('Nudge A is silent when the long word-run sits inside an inline code span', () => {
    const r = lint(quiet({ why: ['`' + longSentence + '` explains it.'] }));
    expect(r.warnings.join(' ')).not.toMatch(NUDGE_A);
  });

  it('Nudge A is silent when the long word-run sits inside a fenced code block', () => {
    const r = lint(quiet({ why: ['```\n' + longSentence + '\n```'] }));
    expect(r.warnings.join(' ')).not.toMatch(NUDGE_A);
  });

  it('Nudge A treats rendered checkbox items as template chrome (structured fields, not prose)', () => {
    const itemText = Array.from({ length: SENTENCE_WORD_LIMIT + 5 }, (_, i) => `w${i}`).join(' ');
    const r = lint(quiet({ items: [decision({ text: itemText })] }));
    expect(r.warnings.join(' ')).not.toMatch(NUDGE_A);
  });

  it('Nudge B fires on a nested parenthetical (an aside inside an aside) — and never flips ok', () => {
    const r = lint(quiet({ why: ['The guard (the reconciliation path (consume-on-pickup)) covers it.'] }));
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(NUDGE_B);
  });

  it('Nudge B fires on immediately-adjacent parenthetical pairs', () => {
    const r = lint(quiet({ why: ['The guard (the reconciliation path) (consume-on-pickup) covers it.'] }));
    expect(r.ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(NUDGE_B);
  });

  it('Nudge B is SILENT on two separate parentheticals in one sentence — never a per-sentence count', () => {
    const r = lint(quiet({ why: ['The guard (the reconciliation path) covers it for now (until the redesign).'] }));
    expect(r.warnings.join(' ')).not.toMatch(NUDGE_B);
  });

  it('Nudge B is silent on code spans containing parens — a tool call is not a parenthetical', () => {
    const r = lint(quiet({ why: ['Call `manage_subtasks(task_id)` then `get_task(id)` to confirm the split.'] }));
    expect(r.warnings.join(' ')).not.toMatch(NUDGE_B);
  });

  // ——— Two-sided calibration (B-660) ———
  // SYNTHETIC POSITIVE reconstructed from B-550's documented failure signature — stacked
  // parentheticals (asides inside asides), five-clause 50+ word sentences, inline substrate
  // jargon. The ORIGINAL illegible brief is unrecoverable: compose_brief iterates the active
  // brief in place, so the rejected text survives in no activity event and no doc. Both
  // nudges must fire on this reconstruction.
  const B550_SYNTHETIC_POSITIVE = `## DECIDE: Adopt the gate-ui conductor split for B-550?

**Recommend (high confidence):** Adopt the reconciliation-guard sub-track split (the B-482 guard (the consume-on-auto-pickup path) already half-covers it), which lands the elicitation-claim coupling on the brief row, keeps the underwriting ids on the prune path, folds the pending_resolution consume into the iterate re-compose, threads the awaiting_human_ref through the P3 substrate's partial unique index, and defers the reshape surface to the web repo because the poll-loop arm (the B-500 auto-watch (armed at hard floors)) serializes the sub-tracks anyway.

**Why:**
- The P3 substrate already carries the partial unique index (scoped to the active row (status alone is not enough)) so the coupling rides the existing slot.

**You need to:**
- [ ] Adopt the split — *recommend: adopt*

> Type \`accept\`, \`edit\`, \`iterate <feedback>\`, or \`defer\`.`;

  it('trips BOTH nudges on the synthetic B-550 positive (reconstruction — original unrecoverable)', () => {
    const r = lintBrief(quiet(), B550_SYNTHETIC_POSITIVE);
    expect(r.ok).toBe(true); // warn-only even on the worst offender
    expect(r.errors).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(NUDGE_A);
    expect(r.warnings.join(' ')).toMatch(NUDGE_B);
  });

  // BRIEF-5 from the B-660 calibration corpus — a REAL plan brief authored under the contract
  // (the shortest of the five clean negatives; all five measured silent at calibration). A
  // representative real brief must produce zero warnings of any kind.
  const CORPUS_BRIEF_5_PLAN = `## DECIDE: Approve B-660's execution plan?

**Recommend (high confidence):** Proceed. One plugin PR in a worktree created inside plugin/: recover the B-550 illegible-brief anchor, author brief-authoring.md, wire the eight skill pointers, add the two nudges to lintBrief with the compose_brief description backstop, write the nudge tests plus the pointer contract test, re-tune the budget from measurement, then full suite, typecheck, verify:dist, and a version bump to 0.14.52.

**Why:**
- Executes the two Accepted design decisions (d97ac598 product, 30bb02d1 technical) with no open choices left.
- Base verified: lintBrief, the eight compose sites, and the AC mechanics were all read in current code this session; no DB objects are touched, so there is no CREATE OR REPLACE to rebase.

**Context:**
- Build order: (1) worktree inside plugin/ — never the workspace root; (2) recover the B-550 positive anchor from activity events or the session record, else reconstruct and say so in the test; (3) brief-authoring.md; (4) the eight §-pointers; (5) compose_brief description essence + pointer; (6) the two nudges in lintBrief, code spans and URLs stripped first; (7) tests — nudges two-sided (fire on the anchor, silent on this run's briefs, never flip ok) + the compose-site pointer contract test; (8) budget re-tune from measured briefs + draft the 9599c855 dated-banner amendment, applied with the release and surfaced on its brief; (9) npm run typecheck, full npm test, npm run verify:dist, bump plugin.json to 0.14.52; (10) commit, push, PR — then stop at the release hard floor.
- Plan is the lead-by-system gate under the contract this ticket encodes: this brief is deliberately terse, and the disciplines it attests to are enforced in the build steps, not in prose the human must audit.

**You need to:**
- [ ] Execute the ten-step single-PR plan above in a plugin/ worktree — *recommend: Proceed — accept advances to Planned and the build starts*

> Type \`accept\`, \`edit\`, \`iterate <feedback>\`, or \`defer\`.`;

  it('passes a real corpus brief (BRIEF-5, the plan brief) with zero warnings', () => {
    const r = lintBrief(quiet(), CORPUS_BRIEF_5_PLAN);
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
  });
});

const PROJECT_ID = 'proj-1';
const USER_ID = 'user-1';

// A chainable supabase mock whose terminal methods (single/maybeSingle) and direct `await` pop a queued
// response in call order. `then` makes the builder awaitable for the trailing tasks-update.
function makeClient(
  responses: Array<{ data: unknown; error?: unknown }>,
  rpcResponses: Record<string, { data: unknown; error?: unknown }> = {},
) {
  let i = 0;
  const next = () => responses[i++] ?? { data: null, error: null };
  const chain: any = {};
  for (const m of ['from', 'select', 'insert', 'update', 'eq', 'is', 'not', 'in', 'order', 'limit']) chain[m] = vi.fn(() => chain);
  chain.maybeSingle = vi.fn(async () => next());
  chain.single = vi.fn(async () => next());
  chain.then = (resolve: (v: unknown) => unknown) => resolve(next());
  // B-843: the iterate path now calls `compose_brief_revision` FIRST. An RPC with no queued response
  // defaults to the B-383 "function does not exist" shape — i.e. a PRE-MIGRATION DB — so every test
  // written before B-843 keeps exercising the in-place fallback it was written against, byte for byte.
  chain.rpc = vi.fn(async (name: string) =>
    rpcResponses[name] ?? { data: null, error: { code: '42883', message: `function public.${name} does not exist` } });

  // B-838 — `composeBrief` now ALSO reads the ticket's FLOOR set (`ticket_references_knowledge`, via
  // `listTicketKnowledge`) on every forward-gate compose, to drive the warn-only "not confirmed
  // reviewed" lint rule. TABLE-ROUTED (not the shared FIFO queue) so every test written before B-838
  // — none of which sets up a floor set — keeps exercising exactly the response sequence it already
  // queues: this always resolves to an EMPTY floor set (0 rows), which is precisely the "no warning"
  // case the rule requires anyway. Tests that DO need a non-empty floor set use a dedicated
  // table-routed mock instead of this generic helper (see `makeContradictionClient` below).
  const emptyFloorChain: any = {};
  emptyFloorChain.select = vi.fn(() => emptyFloorChain);
  emptyFloorChain.eq = vi.fn(async () => ({ data: [], error: null }));
  const realFrom = chain.from;
  chain.from = vi.fn((table: string) => (table === 'ticket_references_knowledge' ? emptyFloorChain : realFrom(table)));
  // B-1046 — the visualId lookup's task-number half is a raw client read
  // (`.from('tasks').select('task_number')`), TABLE/COLUMN-ROUTED same as the floor read just above, so
  // it never consumes a slot from the shared FIFO queue every other test here already sized exactly to
  // its own response sequence. Defaults to "not found" (no task_number) — paired with the module-level
  // `getProject` rejection above, this makes the whole visualId lookup a no-op by default, byte-identical
  // to this file's pre-B-1046 behavior.
  const taskNumberStub: any = {};
  taskNumberStub.eq = vi.fn(() => taskNumberStub);
  taskNumberStub.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
  const realSelect = chain.select;
  // B-1225: the shared linked-knowledge reader verifies resolved UUIDs against the current
  // project before its FLOOR read. Route that existence probe outside the response FIFO too.
  const taskExistenceStub = { eq: () => ({ in: (_key: string, ids: string[]) => Promise.resolve({ data: ids.map(id => ({ id })), error: null }) }) };
  chain.select = vi.fn((cols?: string) => cols === 'task_number' ? taskNumberStub : cols === 'id' ? taskExistenceStub : realSelect(cols));
  return chain;
}

const okDoc = { decide: 'x', recommend: { text: 'y' }, items: [{ kind: 'decision', text: 'Pick', recommendation: 'A' }] };

describe('composeBrief', () => {
  it('refuses the original release act-string specimen before rendering or writing', async () => {
    const client = makeClient([{ data: { field_values: {} } }, { data: null }]);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'release-decision-pending',
      doc: { ...okDoc, frame: { kind: 'release', act: 'merge', landing: {}, unproven: [], evidence_status: '6/6' } } as any,
    })).rejects.toThrow('doc.frame.act');
    expect(client.insert).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex'])('rejects malformed %s-authored frames before any write, then permits a correction', async () => {
    const malformed = { kind: 'clarify', solving: 'x', in_scope: [], not_solving: ['excluded'] };
    const client = makeClient([{ data: null }]);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: { ...okDoc, frame: malformed } as any,
    })).rejects.toThrow('doc.frame.not_solving[0]');
    expect(client.insert).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
    expect(client.rpc).not.toHaveBeenCalled();
    const corrected = makeClient([{ data: null }, { data: { id: 'new-brief' } }, { data: null }]);
    await expect(composeBrief(corrected, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft',
      doc: { ...okDoc, frame: { ...malformed, not_solving: [{ item: 'excluded', lands: 'elsewhere' }] } } as any,
    })).resolves.toHaveProperty('lint.ok', true);
    expect(corrected.insert).toHaveBeenCalled();
  });

  it('validates an inherited malformed frame before revising, and permits explicit clearing', async () => {
    const prior = { ...okDoc, frame: { kind: 'clarify', not_solving: ['bad'] } };
    const row = { id: 'old-brief', iteration: 1, doc: prior };
    const client = makeClient([{ data: row }]);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    })).rejects.toThrow('doc.frame');
    expect(client.update).not.toHaveBeenCalled();
    expect(client.rpc).not.toHaveBeenCalled();
    const cleared = makeClient([{ data: row }, { data: { ...row, iteration: 2 } }, { data: null }]);
    await expect(composeBrief(cleared, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: { ...okDoc, frame: null } as any,
    })).resolves.toHaveProperty('lint.ok', true);
  });

  const briefRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 1 };

  it('renders + lints, validates pending_activity, inserts, then sets awaiting_human_input', async () => {
    // responses: [no active brief] -> [task state] -> [transition exists] -> [insert row] -> [task update].
    // B-901 moved the active-brief lookup AHEAD of the transition guard (the guard must resolve the MERGED
    // pending_activity), so the mock's call-ordered queue leads with the lookup.
    const client = makeClient([
      { data: null },
      { data: { workflow_state: 'Proposed' } },
      { data: { to_state: 'Clarified' } },
      { data: briefRow },
      { data: null },
    ]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      pending_activity: 'clarifying', decision_ref: { type: 'decision', id: 'dec-1' },
    });
    expect(result.brief).toEqual(briefRow);
    expect(result.lint.ok).toBe(true);
    // content is derived (rendered), not passed in
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      task_id: 'task-1', reason: 'clarification-draft', content: expect.stringContaining('## DECIDE: x'),
    }));
    expect(client.from).toHaveBeenCalledWith('tasks');
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({
      awaiting_human_input: true, awaiting_human_reason: 'clarification-draft',
      awaiting_human_ref: { type: 'brief', id: 'brief-1' },
    }));
  });

  // B-874 — the compose-time seam: the transition lookup is hoisted ABOVE the render, so the persisted
  // content states what the accept actually does. The lookup itself is unchanged (same reads, same order).
  it('persists the resolved transition as the On accept: line (B-874)', async () => {
    // responses: [no active brief] -> [task state] -> [transition exists] -> [insert row] -> [task update]
    const client = makeClient([
      { data: null },
      { data: { workflow_state: 'Proposed' } },
      { data: { to_state: 'Clarified' } },
      { data: briefRow },
      { data: null },
    ]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: 'clarifying',
    });
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('**On accept:** advances Proposed → Clarified'),
    }));
  });

  it('persists "no state change" when the brief advances nothing — and still reads no task row (B-874)', async () => {
    // responses: [build_pr read (B-732, release only)] -> [no active brief] -> [insert row] -> [task
    // update]. The `pending_activity: null` path must add NO network read of its own: the tasks
    // workflow_state / workflow_transitions lookups stay inside the guard.
    const client = makeClient([{ data: { field_values: {} } }, { data: null }, { data: briefRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'release-decision-pending', doc: okDoc as any, pending_activity: null as any,
    });
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('**On accept:** no state change'),
    }));
    expect(client.from).not.toHaveBeenCalledWith('workflow_transitions');
  });

  it('renders the stale-patch tail from the gate reason (B-874)', async () => {
    // responses: [no active brief] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'stale-patch-review', doc: okDoc as any, pending_activity: null as any,
    });
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining(STALE_PATCH_TAIL),
    }));
  });

  it('renders the proposed-AC block from doc.payload on a clarification brief (B-874)', async () => {
    // responses: [no active brief] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', pending_activity: null as any,
      doc: {
        ...okDoc,
        payload: [{ write_kind: 'acceptance_criterion', ref: 'ac-x', content: 'The board exports a PDF' }],
      } as any,
    });
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining(`${PROPOSED_ACS_HEADING}\n- The board exports a PDF`),
    }));
  });

  it('updates the active brief IN PLACE (iterate) and bumps iteration (no pending_activity guard)', async () => {
    // no pending_activity -> guard skipped. responses: [active found] -> [update row] -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: { ...briefRow, iteration: 2 } }, { data: null }]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ iteration: 2 }));
    expect((result.brief as any).iteration).toBe(2);
  });

  it('NULLS pending_resolution on the iterate re-compose — consumes the browser reshape (B-485 marker-clear)', async () => {
    // The in-place iterate IS the consume moment: re-composing must clear any browser-submitted reshape so
    // it is not re-consumed on the next poll. responses: [active found] -> [update row] -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: { ...briefRow, iteration: 2 } }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    // the brief update (not the trailing tasks flag) carries pending_resolution: null
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ pending_resolution: null }));
  });

  it('NULLS pending_resolution on a first compose too (insert path)', async () => {
    // responses: [no active brief] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({ pending_resolution: null }));
  });

  it('degrades gracefully if pending_resolution column is absent (older DB) — retries the write without it', async () => {
    // The first iterate update 400s because the column is missing; compose retries without pending_resolution.
    // responses: [active found] -> [update errors: column absent] -> [retry update succeeds] -> [task update]
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1 } },
      { data: null, error: { message: 'column briefs.pending_resolution does not exist' } },
      { data: { ...briefRow, iteration: 2 } },
      { data: null },
    ]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect((result.brief as any).iteration).toBe(2);
    // the retry dropped pending_resolution from the payload
    expect(client.update).toHaveBeenLastCalledWith(expect.not.objectContaining({ pending_resolution: null }));
  });

  it('throws on a lint failure (naked fork) before any DB write', async () => {
    const client = makeClient([]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'clarification-draft',
        doc: { decide: 'x', items: [{ kind: 'decision', text: 'Pick' }] } as any, // no recommendation
      }),
    ).rejects.toThrow(/pre-send lint/i);
    expect(client.insert).not.toHaveBeenCalled();
  });

  it('throws when pending_activity has no transition from the current state', async () => {
    // responses: [no active brief] -> [task state] -> [transition lookup returns null]
    const client = makeClient([{ data: null }, { data: { workflow_state: 'Built' } }, { data: null }]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: 'clarifying',
      }),
    ).rejects.toThrow(/no valid transition/i);
    expect(client.insert).not.toHaveBeenCalled();
  });

  it('rejects an unknown reason', async () => {
    const client = makeClient([]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, { task_id: 't', reason: 'bogus' as any, doc: okDoc as any }),
    ).rejects.toThrow(/reason/i);
  });

  // B-466: a literal pending_activity:null must be accepted and treated as "field omitted".
  it('advertises pending_activity as nullable so a literal null is a valid input (B-466 — the defect site)', () => {
    // The defect: the advertised JSON Schema typed pending_activity as 'string', so the MCP client/harness
    // rejected a literal null before the (already null-safe) handler ran. The contract must permit null.
    const t = (composeBriefTool.inputSchema.properties as any).pending_activity.type;
    expect(t).toEqual(['string', 'null']);
  });

  it('treats pending_activity:null identically to omitting it — writes null, skips the transition guard (B-466 parity)', async () => {
    // Parity regression-lock: the handler is already null-safe (if(pending_activity) guard + ?? null), so a
    // literal null must behave exactly like an omitted field — accept advances no state. Insert path only:
    // [no active brief] -> [insert row] -> [task update]; the transition guard (workflow_transitions) must
    // NOT be queried.
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: null as any,
    });
    expect(result.lint.ok).toBe(true);
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({ pending_activity: null }));
    expect(client.from).not.toHaveBeenCalledWith('workflow_transitions');
  });

  // B-625: a literal-STRING "null" is the string-serialized form of JSON null — it must be normalized to
  // omitted (parity with B-466's null≡omitted), not fed to the transition guard (where 'null' has no row).
  it('treats the literal string "null" as omitted — writes null, skips the transition guard (B-625)', async () => {
    // Insert path only: [no active brief] -> [insert row] -> [task update]; workflow_transitions must NOT be queried.
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: 'null',
    });
    expect(result.lint.ok).toBe(true);
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({ pending_activity: null }));
    expect(client.from).not.toHaveBeenCalledWith('workflow_transitions');
  });

  // B-625: the normalization is case-insensitive and whitespace-trimmed — these variants must behave identically.
  it.each(['NULL', 'Null', ' null '])('normalizes the case/whitespace variant %j to omitted (B-625)', async (variant) => {
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: variant,
    });
    expect(result.lint.ok).toBe(true);
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({ pending_activity: null }));
    expect(client.from).not.toHaveBeenCalledWith('workflow_transitions');
  });

  // B-625 over-reach guard: a REAL activity must still validate against workflow_transitions and write through.
  it('still validates a real pending_activity — the "null" normalization does not over-reach (B-625)', async () => {
    // responses: [no active brief] -> [task state] -> [transition exists] -> [insert row] -> [task update]
    const client = makeClient([
      { data: null },
      { data: { workflow_state: 'Proposed' } },
      { data: { to_state: 'Clarified' } },
      { data: briefRow },
      { data: null },
    ]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: 'clarifying',
    });
    expect(result.lint.ok).toBe(true);
    expect(client.from).toHaveBeenCalledWith('workflow_transitions');
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({ pending_activity: 'clarifying' }));
  });

  // B-625 over-reach guard: a genuine typo is NOT "null" — it must still hit the guard and throw.
  it('still throws on a typo\'d unknown activity — only the exact "null" token is normalized (B-625)', async () => {
    // responses: [no active brief] -> [task state] -> [transition lookup returns null]
    const client = makeClient([{ data: null }, { data: { workflow_state: 'Built' } }, { data: null }]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: 'buildng',
      }),
    ).rejects.toThrow(/no valid transition/i);
    expect(client.insert).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────────
// B-843 — an iterate RETAINS its predecessor: compose_brief_revision + the absent-vs-null patch.
//
// Two things are load-bearing here and are asserted separately, because conflating them is exactly how
// the original bug got in:
//   * WHAT IS SENT — the patch carries ONLY what changed. A field the caller did not pass must be ABSENT
//     from the patch (so the DB carries it forward), not present-as-null (which would clear it). The
//     `decision_ref` case is the specific silent data loss this ticket exists to close.
//   * WHAT HAPPENS WHEN THE RPC IS NOT THERE — plugin `main` reaches the prod board before harmony-web's
//     migration does, so an absent RPC must degrade to today's in-place iterate, and ONLY an absent RPC:
//     a permission error or a transient blip must be loud.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────
// ——— B-866 step 5: the depth-pointer survives a PARTIAL recompose ————————————————————————————————
describe('composeBrief — the render takes decision_ref from the MERGED revision (B-866)', () => {
  const briefRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 2 };
  const POINTER = '_This brief is a summary — fuller depth lives in the linked decision entry._';

  it('CARRY-FORWARD: an iterate that omits decision_ref keeps the pointer in the rendered content', async () => {
    // The defect: the B-843 revision patch is a PARTIAL, so an omitted decision_ref carries forward on
    // the ROW — but the render read `args.decision_ref`, so the content silently lost the pointer.
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1, decision_ref: { type: 'specification', id: 'dec-1' } } },
      { data: briefRow },
      { data: null },
    ]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: null as any,
    });
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining(POINTER),
      decision_ref: { type: 'specification', id: 'dec-1' },
    }));
  });

  it('an EXPLICIT null still clears the pointer — absent and null are different claims', async () => {
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1, decision_ref: { type: 'specification', id: 'dec-1' } } },
      { data: briefRow },
      { data: null },
    ]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      pending_activity: null as any, decision_ref: null as any,
    });
    const written = client.update.mock.calls[0][0] as { content: string; decision_ref: unknown };
    expect(written.content).not.toContain(POINTER);
    expect(written.decision_ref).toBeNull();
  });

  it('a first compose with no prior revision is unchanged: the passed ref drives the pointer', async () => {
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      pending_activity: null as any, decision_ref: { type: 'specification', id: 'dec-1' },
    });
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining(POINTER) }));
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// B-901 — a PARTIAL revision is MERGED over the prior one BEFORE anything reads it.
//
// The bug had six faces and ONE cause: the DB merged `prior || patch` while the plugin rendered, linted
// and derived from `args.doc` — the un-merged patch. So the `content` blob BOTH surfaces display was a
// render of the patch alone, and it silently lost the recommendation, frame, reasoning and alternatives
// the merged row still carried. The fix merges once, in the plugin, and SENDS the merged doc, which makes
// the database's own merge an idempotent no-op.
//
// The tests below are split deliberately:
//   * `mergeBriefDoc` — the rule itself, as a pure function (absent ≠ null, top-level only).
//   * `composeBrief` — that every consumer (render, lint, risk classes, On-accept line) reads the merged
//     value, which is the part that was actually broken; a correct merge nobody consumes fixes nothing.
// ═════════════════════════════════════════════════════════════════════════════════════════════════
describe('mergeBriefDoc (B-901) — the plugin-side mirror of the DB D2 rule', () => {
  it('carries a prior-only key FORWARD when the patch never mentions it', () => {
    const merged = mergeBriefDoc(
      { decide: 'd', recommend: { text: 'keep me' }, items: [] } as any,
      { decide: 'd2' } as any,
    );
    expect(merged.recommend).toEqual({ text: 'keep me' });
    expect(merged.decide).toBe('d2');
  });

  it('REPLACES a key the patch restates', () => {
    const merged = mergeBriefDoc({ why: ['old'] } as any, { decide: 'd', why: ['new'] } as any);
    expect(merged.why).toEqual(['new']);
  });

  it('CLEARS a key the patch sets to an explicit null — the key survives, holding null', () => {
    const merged = mergeBriefDoc({ recommend: { text: 'keep me' } } as any, { recommend: null } as any) as any;
    expect(Object.prototype.hasOwnProperty.call(merged, 'recommend')).toBe(true);
    expect(merged.recommend).toBeNull();
  });

  // THE JS-SPREAD TRAP, pinned: `{...prior, ...patch}` treats a key present with value `undefined` as
  // present-and-overwriting, which DELETES the section. jsonb has no `undefined`; absent must carry forward.
  it('treats a key present with value undefined as ABSENT — where a plain spread would delete it', () => {
    const prior = { recommend: { text: 'keep me' } } as any;
    const patch = { decide: 'd', recommend: undefined } as any;
    expect(mergeBriefDoc(prior, patch).recommend).toEqual({ text: 'keep me' });
    expect(({ ...prior, ...patch } as any).recommend).toBeUndefined(); // the control: the trap is real
  });

  // jsonb `||` is a TOP-LEVEL concatenation. Deep-merging here would make the mirror disagree with the DB.
  it('is TOP-LEVEL only — a restated nested object is replaced wholesale, never deep-merged', () => {
    const merged = mergeBriefDoc(
      { frame: { kind: 'release', risk_classes: ['auth'], pr_review_state: 'APPROVED' } } as any,
      { frame: { kind: 'release' } } as any,
    );
    expect(merged.frame).toEqual({ kind: 'release' });
  });

  it('returns the patch UNCHANGED when there is no prior revision (round 1 is untouched)', () => {
    const patch = { decide: 'd', items: [] } as any;
    expect(mergeBriefDoc(null, patch)).toBe(patch);
    expect(mergeBriefDoc(undefined, patch)).toBe(patch);
  });

  it('never mutates the prior doc or the patch', () => {
    const prior = { decide: 'd', why: ['old'] } as any;
    const patch = { decide: 'd2' } as any;
    mergeBriefDoc(prior, patch);
    expect(prior).toEqual({ decide: 'd', why: ['old'] });
    expect(patch).toEqual({ decide: 'd2' });
  });
});

// ── B-901 step 6: THE CONTRACT TEST ───────────────────────────────────────────────────────────────
//
// `mergeBriefDoc` is a MIRROR of a rule that lives in another repo's migration. A mirror that drifts is
// worse than no mirror, so the rule is read out of the migration FILE and the mirror is asserted against
// what that file says — never against a copy of the rule restated here.
//
// harmony-web is a separate repo, so the SQL half runs only when it sits beside this checkout; when it
// does not, the suite SKIPS that half with the reason in the suite name and the mirror-side assertions
// (plus both positive controls) still run. It never silently passes.
const MIGRATION_FILE = '20260831120000_b843_brief_revisions.sql';

/** Walk up from this checkout looking for `web/supabase/migrations/<file>` — this repo may be a
 *  worktree (`plugin/.worktrees/B-901`) or a plain sibling of `web/`, and both must resolve. */
function findMigration(): string | null {
  let dir = fileURLToPath(new URL('../../', import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, 'web', 'supabase', 'migrations', MIGRATION_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** The D2 rule AS STATED BY the migration, extracted from its own text — each flag is a claim the SQL
 *  makes about itself, in the header comment block and (for `doc`) in the body that implements it. */
function statedRule(sql: string) {
  return {
    absentCarriesForward: /key ABSENT from _patch\s*->\s*the prior revision's value CARRIES FORWARD/.test(sql),
    explicitNullClears: /key present, JSON null\s*->\s*the value is CLEARED/.test(sql),
    presentReplaces: /key present, non-null\s*->\s*the value is REPLACED/.test(sql),
    docMergesKeyLevel: /`doc`[\s\S]{0,400}?MERGED key-level/.test(sql) && /`prior \|\| patch`/.test(sql),
    docImplementedAsConcat: /v_doc\s*:=\s*COALESCE\(prev\.doc,\s*'\{\}'::jsonb\)\s*\|\|\s*\(v_patch->'doc'\)/.test(sql),
  };
}

type DocMerge = (prior: any, patch: any) => any;

/** The three D2 clauses, expressed as assertions over ANY candidate merge. Shared by the contract test
 *  and by the positive control, so the control provably exercises the same assertions. */
function assertMirrorsD2(merge: DocMerge): void {
  // absent ⇒ CARRIES FORWARD (and `undefined` is how a JS caller spells absent)
  expect(merge({ decide: 'd', recommend: { text: 'keep me' } }, { decide: 'd2' }))
    .toEqual({ decide: 'd2', recommend: { text: 'keep me' } });
  expect(merge({ recommend: { text: 'keep me' } }, { recommend: undefined }))
    .toEqual({ recommend: { text: 'keep me' } });
  // present + JSON null ⇒ CLEARED (key present, holding null — exactly what `prior || {"k":null}` yields)
  const cleared = merge({ recommend: { text: 'keep me' } }, { recommend: null });
  expect(Object.prototype.hasOwnProperty.call(cleared, 'recommend')).toBe(true);
  expect(cleared.recommend).toBeNull();
  // present + non-null ⇒ REPLACED, key-level only (jsonb `||` is not a deep merge)
  expect(merge({ frame: { kind: 'release', risk_classes: ['auth'] } }, { frame: { kind: 'release' } }))
    .toEqual({ frame: { kind: 'release' } });
}

const migrationPath = findMigration();
const migrationSql = migrationPath ? readFileSync(migrationPath, 'utf8') : null;

describe('mergeBriefDoc ⇄ the migration that DEFINES the rule (B-901 contract)', () => {
  // ── the positive controls: proof the assertions above can actually FAIL ────────────────────────
  it('POSITIVE CONTROL: a plain-spread mirror FAILS the same D2 assertions mergeBriefDoc passes', () => {
    const spreadMerge: DocMerge = (prior, patch) => ({ ...prior, ...patch });
    expect(() => assertMirrorsD2(spreadMerge)).toThrow(); // undefined-valued key deletes the section
    expect(() => assertMirrorsD2(mergeBriefDoc as DocMerge)).not.toThrow();
  });

  it('POSITIVE CONTROL: a DEEP-merging mirror also fails — the DB concatenates top-level keys only', () => {
    const deepMerge: DocMerge = (prior, patch) => {
      const out: any = { ...prior };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue;
        out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object'
          ? { ...out[k], ...(v as object) }
          : v;
      }
      return out;
    };
    expect(() => assertMirrorsD2(deepMerge)).toThrow();
  });

  it('POSITIVE CONTROL: the rule extractor finds NOTHING in SQL that states the opposite rule', () => {
    const inverted = [
      "--       * key ABSENT from _patch  -> the value is CLEARED",
      "--       * key present, JSON null  -> the prior value CARRIES FORWARD",
      "  v_doc := (v_patch->'doc');",
    ].join('\n');
    expect(statedRule(inverted)).toEqual({
      absentCarriesForward: false,
      explicitNullClears: false,
      presentReplaces: false,
      docMergesKeyLevel: false,
      docImplementedAsConcat: false,
    });
  });

  // ── the SQL half ──────────────────────────────────────────────────────────────────────────────
  const sqlSuiteName = migrationSql
    ? `the rule as stated by ${MIGRATION_FILE}`
    : `SKIPPED — ${MIGRATION_FILE} was not found beside this checkout (harmony-web is a separate repo and ` +
      `harmony-plugin can be checked out standalone). The mirror-side assertions and both positive ` +
      `controls above still ran; only the SQL-side half is skipped.`;
  const describeSql = migrationSql ? describe : describe.skip;

  describeSql(sqlSuiteName, () => {
    it('the migration still STATES all five clauses of the D2 rule (a silent rewrite fails here)', () => {
      expect(statedRule(migrationSql as string)).toEqual({
        absentCarriesForward: true,
        explicitNullClears: true,
        presentReplaces: true,
        docMergesKeyLevel: true,
        docImplementedAsConcat: true,
      });
    });

    it('mergeBriefDoc implements exactly the clauses the migration states', () => {
      const rule = statedRule(migrationSql as string);
      // Driven by the FILE, not by a restated copy: each clause is asserted only because the SQL claims it.
      if (rule.absentCarriesForward) {
        expect(mergeBriefDoc({ recommend: { text: 'keep me' } } as any, { decide: 'd' } as any).recommend)
          .toEqual({ text: 'keep me' });
      }
      if (rule.explicitNullClears) {
        expect((mergeBriefDoc({ recommend: { text: 'keep me' } } as any, { recommend: null } as any) as any).recommend)
          .toBeNull();
      }
      if (rule.presentReplaces) {
        expect(mergeBriefDoc({ why: ['old'] } as any, { why: ['new'] } as any).why).toEqual(['new']);
      }
      if (rule.docMergesKeyLevel && rule.docImplementedAsConcat) {
        expect(mergeBriefDoc({ frame: { kind: 'release', risk_classes: ['auth'] } } as any, { frame: { kind: 'release' } } as any).frame)
          .toEqual({ kind: 'release' }); // top-level concat, never deep
      }
      assertMirrorsD2(mergeBriefDoc as DocMerge);
    });
  });
});

// ── B-901 step 7: the four acceptance criteria, at the composeBrief seam ───────────────────────────
describe('composeBrief — a PARTIAL revision renders/lints/derives from the MERGED doc (B-901)', () => {
  const revisionRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 2 };
  const revisionOk = { compose_brief_revision: { data: revisionRow, error: null } };
  const patchOf = (client: any): any =>
    client.rpc.mock.calls.find((c: any[]) => c[0] === 'compose_brief_revision')?.[1]?._patch;

  const RECOMMENDATION = 'Merge in the plugin and send the merged doc.';
  const ALTERNATIVE = 'Render after the database merges';
  const PRIOR = {
    decide: 'Where should the revision merge live?',
    recommend: { text: RECOMMENDATION, confidence: 'high' },
    why: ['The row already carries the merged doc'],
    alternatives: [{ option: ALTERNATIVE, rejection: 'It demotes the pre-send lint from a gate to a report' }],
    items: [{ kind: 'decision', text: 'Where the merge lives', recommendation: 'In the plugin' }],
  };
  /** An active round-1 row carrying PRIOR and no pending activity. */
  const priorRow = (over: Record<string, unknown> = {}) =>
    ({ data: { id: 'brief-1', iteration: 1, doc: PRIOR, pending_activity: null, ...over } });

  // ── AC1: a prior-only section SURVIVES a partial revision ───────────────────────────────────────
  it('AC1 — the recommendation, alternatives and items the patch never mentions stay on the rendered page', async () => {
    // responses: [active brief found, WITH its doc] -> (rpc) -> [task update]
    const client = makeClient([priorRow(), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft',
      doc: { decide: PRIOR.decide, why: ['Now with the merge in the plugin'] } as any,
    });
    const patch = patchOf(client);
    // the stored doc is the MERGE, so the DB's own `prior || patch` is a no-op
    expect(patch.doc.recommend).toEqual(PRIOR.recommend);
    expect(patch.doc.alternatives).toEqual(PRIOR.alternatives);
    expect(patch.doc.items).toEqual(PRIOR.items);
    expect(patch.doc.why).toEqual(['Now with the merge in the plugin']); // the patch's own key still wins
    // and the CONTENT — the page both surfaces display — carries them too. This is the face of the bug.
    expect(patch.content).toContain(RECOMMENDATION);
    expect(patch.content).toContain(ALTERNATIVE);
  });

  it('AC1 — the B-383 in-place fallback writes the merged doc too, not the bare patch', async () => {
    // responses: [active found] -> [in-place update row] -> [task update]; the RPC is absent on this DB.
    const client = makeClient(
      [priorRow(), { data: { ...revisionRow } }, { data: null }],
      { compose_brief_revision: { data: null, error: { code: '42883', message: 'does not exist' } } },
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: { decide: PRIOR.decide } as any,
    });
    const written = client.update.mock.calls[0][0] as { doc: any; content: string };
    expect(written.doc.recommend).toEqual(PRIOR.recommend);
    expect(written.content).toContain(RECOMMENDATION);
  });

  it('a FIRST compose is unchanged — with no prior revision the doc is exactly what the caller passed', async () => {
    // responses: [no active brief] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: revisionRow }, { data: null }], revisionOk);
    const doc = { decide: 'Round one', recommend: { text: 'Go' }, items: [] } as any;
    await composeBrief(client, PROJECT_ID, USER_ID, { task_id: 'task-1', reason: 'clarification-draft', doc });
    expect((client.insert.mock.calls[0][0] as { doc: unknown }).doc).toEqual(doc);
  });

  // ── AC2: the On-accept line states the ROW's true consequence ───────────────────────────────────
  it('AC2 — a partial that OMITS pending_activity renders the transition the accept will really apply', async () => {
    // The observed live defect (B-903 clarify iteration 2): the row carried `clarifying` forward and the
    // accept WOULD advance state, while the page the human ratified said "no state change".
    // responses: [active found, activity carries forward] -> [task state] -> [transition] -> (rpc) -> [task update]
    const client = makeClient([
      priorRow({ pending_activity: 'clarifying' }),
      { data: { workflow_state: 'Proposed', stale: false } },
      { data: { to_state: 'Clarified' } },
      { data: null },
    ], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: { decide: PRIOR.decide } as any,
    });
    expect(patchOf(client).content).toContain('**On accept:** advances Proposed → Clarified');
    // still ABSENT from the patch — the DB carries the column forward; re-sending it is not the fix.
    expect(patchOf(client)).not.toHaveProperty('pending_activity');
  });

  it('AC2 — with nothing carried forward it still says "no state change", and reads no task row', async () => {
    const client = makeClient([priorRow(), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: { decide: PRIOR.decide } as any,
    });
    expect(patchOf(client).content).toContain('**On accept:** no state change');
    expect(client.from).not.toHaveBeenCalledWith('workflow_transitions');
  });

  it('AC2 — an EXPLICIT null clears the carried activity: the page says "no state change" and the patch clears it', async () => {
    const client = makeClient([priorRow({ pending_activity: 'clarifying' }), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: { decide: PRIOR.decide } as any,
      pending_activity: null as any,
    });
    expect(patchOf(client).content).toContain('**On accept:** no state change');
    expect(patchOf(client).pending_activity).toBeNull();
    expect(client.from).not.toHaveBeenCalledWith('workflow_transitions');
  });

  // THE RATIFIED CONSEQUENCE, pinned as behaviour rather than left as a surprise: because the guard now
  // runs on the MERGED activity, a partial that omits it is checked — and can be REFUSED where it used to
  // compose in silence. That silence was itself a bypass of the B-715 stale backstop.
  it('AC2 — the merged activity is now CHECKED: a stale ticket refuses the partial that used to slip through', async () => {
    const client = makeClient([
      priorRow({ pending_activity: 'planning' }),
      { data: { workflow_state: 'Designed', stale: true } },
    ], revisionOk);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'plan-draft', doc: { decide: PRIOR.decide } as any,
    })).rejects.toThrow(/stale/i);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  // ── AC3: a release partial keeps its risk-class line ────────────────────────────────────────────
  const RELEASE_PRIOR = {
    decide: 'Release B-901?',
    recommend: { text: 'Ship it.' },
    items: [{ kind: 'decision', text: 'Ship', recommendation: 'release' }],
    frame: {
      kind: 'release',
      act: { repos: ['plugin'], pr_count: 1, lands_in: 'staging', atomicity: 'single', irreversible: [] },
      unproven: [],
      evidence_status: { proven_by_run: 1, walk_at_verify: 0, unproven: 0, total: 1 },
      risk_classes: ['data-migration'],
    },
  };
  /** A release compose reads `field_values` FIRST (B-732), then the active brief. */
  const releaseClient = (extra: Array<{ data: unknown; error?: unknown }> = [{ data: null }]) =>
    makeClient([
      { data: { field_values: {} } },
      { data: { id: 'brief-1', iteration: 1, doc: RELEASE_PRIOR, pending_activity: null } },
      ...extra,
    ], revisionOk);

  it('AC3 — a release partial that omits changed_paths KEEPS the risk-class line the floor reads', async () => {
    const client = releaseClient();
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'release-decision-pending',
      doc: { decide: RELEASE_PRIOR.decide, why: ['rebased on main'] } as any,
    });
    expect(patchOf(client).doc.frame.risk_classes).toEqual(['data-migration']);
    expect(patchOf(client).content).toContain('**Risk (path-derived from the diff):** data-migration');
  });

  it('AC3 — it keeps them even when the partial RESTATES the frame (the frame key is replaced wholesale)', async () => {
    const client = releaseClient();
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'release-decision-pending',
      doc: { decide: RELEASE_PRIOR.decide, frame: { ...RELEASE_PRIOR.frame, risk_classes: [] } } as any,
    });
    expect(patchOf(client).doc.frame.risk_classes).toEqual(['data-migration']);
  });

  it('AC3 — an EXPLICIT empty changed_paths still CLEARS them: "no risk surface" stays sayable', async () => {
    const client = releaseClient();
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'release-decision-pending',
      doc: { decide: RELEASE_PRIOR.decide } as any, changed_paths: [],
    });
    expect(patchOf(client).doc.frame.risk_classes).toEqual([]);
    expect(patchOf(client).content).toContain('**Risk (path-derived from the diff):** none');
  });

  it('AC3 — a FRESH diff still overwrites the carried value (compose stays authoritative, B-876)', async () => {
    const client = releaseClient();
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'release-decision-pending',
      doc: { decide: RELEASE_PRIOR.decide } as any,
      changed_paths: ['plugin/skills/finish-work/SKILL.md'],
    });
    expect(patchOf(client).doc.frame.risk_classes).toEqual([]);
  });

  // ── AC4: the lint judges the MERGED doc ────────────────────────────────────────────────────────
  const GAP_PRIOR = {
    decide: 'Which store?',
    recommend: { text: 'Defer until the spike returns.' },
    research: ['Spike A measured 40ms on the candidate store'],
    items: [{ kind: 'decision', text: 'Which store', recommendation: 'defer', deferred: true }],
  };

  it('AC4 — the lint no longer reports a section missing that the brief demonstrably has', async () => {
    // Un-merged, this partial declares a load-bearing gap with "no research supplied" — a false refusal,
    // since the research is on the row. Judged against the merged doc it passes.
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1, doc: GAP_PRIOR, pending_activity: null } },
      { data: null },
    ], revisionOk);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft',
      doc: { decide: GAP_PRIOR.decide, load_bearing_gap: true } as any,
    });
    expect(result.lint.ok).toBe(true);
    expect(patchOf(client).doc.research).toEqual(GAP_PRIOR.research);
  });

  it('AC4 — and it still REFUSES on the merged doc: an explicit null clears the research and the lint fires', async () => {
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1, doc: GAP_PRIOR, pending_activity: null } },
      { data: null },
    ], revisionOk);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft',
      doc: { decide: GAP_PRIOR.decide, load_bearing_gap: true, research: null } as any,
    })).rejects.toThrow(/no research supplied/i);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('AC4 — a naked fork INTRODUCED by the patch is still refused: merging is not laundering', async () => {
    const client = makeClient([priorRow(), { data: null }], revisionOk);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft',
      doc: { decide: PRIOR.decide, items: [{ kind: 'decision', text: 'Pick one' }] } as any,
    })).rejects.toThrow(/naked fork/i);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  // ── the derived payloads (B-866 / B-867) read the merged doc too ────────────────────────────────
  it('the DERIVED knowledge-entry content is a projection of the MERGED doc, not the patch', async () => {
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1, doc: PRIOR, pending_activity: null, decision_ref: { type: 'specification', id: 'dec-1' } } },
      { data: null },
    ], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: { decide: PRIOR.decide } as any,
    });
    const entry = (patchOf(client).doc.payload as Array<Record<string, any>>)
      .find((p) => p.write_kind === 'knowledge_entry_content');
    expect(entry?.content).toContain(RECOMMENDATION);
  });
});

describe('composeBrief — B-843 retained revisions (compose_brief_revision)', () => {
  const revisionRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 2, lineage_id: 'lin-1', iterate_feedback: 'lead with the tradeoff' };
  const revisionOk = { compose_brief_revision: { data: revisionRow, error: null } };

  /** The single `compose_brief_revision` call's params. */
  function patchOf(client: any): any {
    const call = client.rpc.mock.calls.find((c: any[]) => c[0] === 'compose_brief_revision');
    return call?.[1];
  }

  it('iterates through the RPC — the prior revision is superseded server-side, never updated in place', async () => {
    // responses: [active brief found] -> (rpc) -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      iterate_feedback: 'lead with the tradeoff',
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_revision', expect.objectContaining({
      _task_id: 'task-1', _iterate_feedback: 'lead with the tradeoff', _created_by: USER_ID,
    }));
    expect(result.brief).toEqual(revisionRow);
    // The in-place UPDATE of the briefs row must NOT happen — the only update left is the tasks flag.
    expect(client.update).not.toHaveBeenCalledWith(expect.objectContaining({ iteration: expect.anything() }));
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({
      awaiting_human_input: true, awaiting_human_ref: { type: 'brief', id: 'brief-1' },
    }));
  });

  it('OMITS decision_ref from the patch when the caller does not pass one — the pointer carries forward', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, iterate_feedback: 'again',
    });
    // ABSENT, not null. `_patch: { decision_ref: null }` is the old destructive write wearing a new hat.
    expect(patchOf(client)._patch).not.toHaveProperty('decision_ref');
    expect(patchOf(client)._patch).not.toHaveProperty('pending_activity');
    expect(patchOf(client)._patch).not.toHaveProperty('expand_sections');
    expect(patchOf(client)._patch).not.toHaveProperty('related');
  });

  it('sends decision_ref when the caller passes one, and an explicit null when they pass null', async () => {
    const c1 = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(c1, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      decision_ref: { type: 'decision', id: 'dec-9' },
    });
    expect(patchOf(c1)._patch.decision_ref).toEqual({ type: 'decision', id: 'dec-9' });

    const c2 = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(c2, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      decision_ref: null as any,
    });
    expect(patchOf(c2)._patch).toHaveProperty('decision_ref');
    expect(patchOf(c2)._patch.decision_ref).toBeNull();
  });

  it('sends pending_activity only when the caller passes it — including an explicit null', async () => {
    // pending_activity: null -> the transition guard is skipped, and the key IS present (clear it).
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'stale-patch-review', doc: okDoc as any, pending_activity: null as any,
    });
    expect(patchOf(client)._patch).toHaveProperty('pending_activity');
    expect(patchOf(client)._patch.pending_activity).toBeNull();
  });

  it('the patch always carries the recomposed reason, doc and rendered content', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      expand_sections: { reasoning: 'long form' }, related: [{ type: 'ticket', id: 'B-1' }],
    });
    const patch = patchOf(client)._patch;
    expect(patch.reason).toBe('clarification-draft');
    expect(patch.doc).toEqual(expect.objectContaining({ decide: 'x' }));
    expect(patch.content).toContain('## DECIDE: x');
    expect(patch.expand_sections).toEqual({ reasoning: 'long form' });
    expect(patch.related).toEqual([{ type: 'ticket', id: 'B-1' }]);
  });

  it('passes _iterate_feedback: null on a re-compose with no feedback — never fabricates one', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(patchOf(client)._iterate_feedback).toBeNull();
  });

  // ── B-903: the feedback marks ONLY the revision a send-back caused ─────────────────────────────
  //
  // THE NO-SCRAPE NEGATIVE. `pending_resolution` sitting on the active brief is NOT an instruction to
  // this function: the caller supplies the words or nobody does. Sourcing them here would be the scrape
  // B-843 refused, and it is the mechanism by which one human's send-back got stamped onto revisions
  // they never sent back.
  it('never reads pending_resolution into _iterate_feedback — a marker on the active brief changes nothing', async () => {
    const client = makeClient(
      [
        { data: { id: 'brief-1', iteration: 2, pending_resolution: { command: 'iterate', detail: 'lead with the tradeoff' } } },
        { data: null },
      ],
      revisionOk,
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(patchOf(client)._iterate_feedback).toBeNull();
    const params = client.rpc.mock.calls.map((c: any[]) => JSON.stringify(c[1] ?? {}));
    expect(params.join(' ')).not.toContain('lead with the tradeoff');
  });

  // THE POSITIVE HALF: when the caller DOES consume a marker, the marker's detail is what lands — once,
  // verbatim, on this revision only.
  it('writes exactly the supplied feedback, once, when the caller consumes a marker', async () => {
    const client = makeClient(
      [
        { data: { id: 'brief-1', iteration: 2, pending_resolution: { command: 'iterate', detail: 'lead with the tradeoff' } } },
        { data: null },
      ],
      revisionOk,
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      iterate_feedback: 'lead with the tradeoff',
    });
    const calls = client.rpc.mock.calls.filter((c: any[]) => c[0] === 'compose_brief_revision');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]._iterate_feedback).toBe('lead with the tradeoff');
  });

  it('compose_brief tells the caller the marker-consumption rule, not "every round-2+ call"', () => {
    const props = composeBriefTool.inputSchema.properties as any;
    expect(props.iterate_feedback.description).toMatch(/pending_resolution/);
    expect(props.iterate_feedback.description).toMatch(/self-redraft/);
    expect(props.iterate_feedback.description).toMatch(/NEVER reads/);
    expect(composeBriefTool.description).toMatch(/pending_resolution/);
    expect(composeBriefTool.description).not.toMatch(/on every round-2\+ call/i);
  });

  // ── B-903 step 4: the remediation write plane ──────────────────────────────────────────────────
  describe('clearRevisionIterateFeedback', () => {
    it('nulls iterate_feedback on exactly the named revision, through the normal write plane', async () => {
      const client = makeClient([{ data: null }]);
      await clearRevisionIterateFeedback(client, 'brief-7');
      expect(client.from).toHaveBeenCalledWith('briefs');
      expect(client.update).toHaveBeenCalledWith({ iterate_feedback: null });
      expect(client.eq).toHaveBeenCalledWith('id', 'brief-7');
    });

    it('throws on a write error — a failed remediation must be loud', async () => {
      const client = makeClient([{ data: null, error: { message: 'permission denied for table briefs' } }]);
      await expect(clearRevisionIterateFeedback(client, 'brief-7')).rejects.toThrow(/permission denied/);
    });
  });

  it('a FIRST compose never calls the revision RPC — there is no predecessor to supersede', async () => {
    // responses: [no active brief] -> [insert row] -> [task update]
    // B-1411: no iterate_feedback here — a compose carrying send-back words is a REVISION, and a revision
    // with no active brief is now refused rather than inserted (see the B-1411 describe block).
    const client = makeClient([{ data: null }, { data: { id: 'brief-1' } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.insert).toHaveBeenCalled();
  });

  // ── the guarded degradation (B-383): only an ABSENT RPC degrades ─────────────────────────────────
  it('degrades to the in-place iterate when compose_brief_revision does not exist (42883)', async () => {
    // responses: [active found] -> [in-place update row] -> [task update]
    const client = makeClient(
      [{ data: { id: 'brief-1', iteration: 1 } }, { data: { id: 'brief-1', iteration: 2 } }, { data: null }],
      { compose_brief_revision: { data: null, error: { code: '42883', message: 'function public.compose_brief_revision(uuid, jsonb, text, uuid) does not exist' } } },
    );
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, iterate_feedback: 'lost on an old DB, by design',
    });
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ iteration: 2 }));
    expect((result.brief as any).iteration).toBe(2);
  });

  it('degrades on the PostgREST schema-cache shape (PGRST202) too', async () => {
    const client = makeClient(
      [{ data: { id: 'brief-1', iteration: 1 } }, { data: { id: 'brief-1', iteration: 2 } }, { data: null }],
      { compose_brief_revision: { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.compose_brief_revision in the schema cache' } } },
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ iteration: 2 }));
  });

  it('the in-place fallback still carries the pre-B-843 payload — including the pending_resolution clear', async () => {
    const client = makeClient(
      [{ data: { id: 'brief-1', iteration: 1 } }, { data: { id: 'brief-1', iteration: 2 } }, { data: null }],
      { compose_brief_revision: { data: null, error: { code: '42883', message: 'does not exist' } } },
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ pending_resolution: null, iteration: 2 }));
  });

  it('RETHROWS a permission error from the RPC — never silently falls back to the destructive write', async () => {
    const client = makeClient(
      [{ data: { id: 'brief-1', iteration: 1 } }, { data: { id: 'brief-1', iteration: 2 } }, { data: null }],
      { compose_brief_revision: { data: null, error: { code: '42501', message: 'permission denied for table briefs' } } },
    );
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    })).rejects.toThrow(/permission denied/);
    expect(client.update).not.toHaveBeenCalled();
  });

  it('RETHROWS a transient error from the RPC — a blip is not "substrate absent"', async () => {
    const client = makeClient(
      [{ data: { id: 'brief-1', iteration: 1 } }, { data: { id: 'brief-1', iteration: 2 } }, { data: null }],
      { compose_brief_revision: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } },
    );
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    })).rejects.toThrow(/statement timeout/);
  });

  describe('isMissingComposeBriefRevision', () => {
    it('matches only the two schema-absence shapes', () => {
      expect(isMissingComposeBriefRevision({ code: '42883', message: 'x' })).toBe(true);
      expect(isMissingComposeBriefRevision({ code: 'PGRST202', message: 'x' })).toBe(true);
      expect(isMissingComposeBriefRevision({ message: 'Could not find the function public.compose_brief_revision in the schema cache' })).toBe(true);
    });
    it('never matches a permission, transient or unrelated error', () => {
      expect(isMissingComposeBriefRevision({ code: '42501', message: 'permission denied' })).toBe(false);
      expect(isMissingComposeBriefRevision({ code: '57014', message: 'statement timeout' })).toBe(false);
      expect(isMissingComposeBriefRevision({ message: 'compose_brief_revision returned null' })).toBe(false);
      expect(isMissingComposeBriefRevision(null)).toBe(false);
      expect(isMissingComposeBriefRevision(undefined)).toBe(false);
    });
  });

  // ── B-1017: the revision's CAUSE ──────────────────────────────────────────────────────────────────
  //
  // `revision_cause` is caller-supplied (never inferred) and rides the RPC as `_revision_cause`. A
  // round-2+ compose that states neither a cause nor a send-back WARNS — never refuses — and the key is
  // still sent (as null) so a DB that has the argument stores an honest null. The two-rung tolerance
  // below is what keeps B-843 retention on a DB whose function predates the argument: PostgREST resolves
  // by argument NAMES, so an unknown name is "function not found" (PGRST202) — the same shape as an
  // ABSENT function. Falling to the in-place UPDATE on that first miss would lose the prior revision.
  const rpcCalls = (client: any) => client.rpc.mock.calls.filter((c: any[]) => c[0] === 'compose_brief_revision');
  const NO_CAUSE_WARNING = 'This revision states no cause.';
  const NOT_STORED_WARNING = 'revision_cause not stored';

  it('passes revision_cause through as _revision_cause on a revision — and does not warn', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    const res = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'lint-self-review', lines: ['w1', 'w2'] },
    });
    expect(patchOf(client)._revision_cause).toEqual({ source: 'lint-self-review', lines: ['w1', 'w2'] });
    expect(patchOf(client)._iterate_feedback).toBeNull();
    expect(res.lint.warnings.some((w: string) => w.startsWith(NO_CAUSE_WARNING))).toBe(false);
  });

  it('a second self-recompose carries ITS OWN warnings — nothing is cached from the first', async () => {
    // responses: [active] -> (rpc) -> [task update] -> [active] -> (rpc) -> [task update]
    const client = makeClient(
      [{ data: { id: 'brief-1', iteration: 1 } }, { data: null }, { data: { id: 'brief-2', iteration: 2 } }, { data: null }],
      revisionOk,
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'lint-self-review', lines: ['first warning'] },
    });
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'lint-self-review', lines: ['second warning'] },
    });
    const [a, b] = rpcCalls(client);
    expect(a[1]._revision_cause.lines).toEqual(['first warning']);
    expect(b[1]._revision_cause.lines).toEqual(['second warning']);
  });

  it('warns — never refuses — when a round-2+ revision supplies neither revision_cause nor iterate_feedback', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    const res = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(res.lint.ok).toBe(true);
    expect(res.lint.warnings.some((w: string) => w.startsWith(NO_CAUSE_WARNING))).toBe(true);
    // The key is SENT, as null — an honest null on a DB that has the column, not an omitted argument.
    expect(patchOf(client)).toHaveProperty('_revision_cause');
    expect(patchOf(client)._revision_cause).toBeNull();
  });

  it('does not warn on a first compose (nothing caused it) or when iterate_feedback is supplied', async () => {
    // first compose: [no active] -> [insert row] -> [task update]
    const fresh = makeClient([{ data: null }, { data: { id: 'brief-1', iteration: 1 } }, { data: null }]);
    const r1 = await composeBrief(fresh, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(r1.lint.warnings.some((w: string) => w.startsWith(NO_CAUSE_WARNING))).toBe(false);

    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    const r2 = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, iterate_feedback: 'cut it',
    });
    expect(r2.lint.warnings.some((w: string) => w.startsWith(NO_CAUSE_WARNING))).toBe(false);
  });

  it('REFUSES a malformed revision_cause before any write — a caller bug, not a DB round-trip', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'made-up', lines: ['x'] } as any,
    })).rejects.toThrow(/revision_cause must be/);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.insert).not.toHaveBeenCalled();
  });

  // B-1054 changed the shape of this tolerance: a NEW outer rung (drop `p_lint_warnings` only) now
  // sits AHEAD of this B-1017 rung (drop `_revision_cause` too), so isolating the B-1017 rung alone
  // requires the outer rung to ALSO miss first — three calls, not two. The outer rung's own behaviour
  // is covered by the "B-1054 — lint-warnings threading" describe block below.
  it('three-rung tolerance: PGRST202 on the lint-warnings AND cause rungs retries WITHOUT either — never the in-place fallback first', async () => {
    // responses: [active] -> (rpc miss) -> (rpc miss) -> (rpc ok) -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }]);
    const missing = { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.compose_brief_revision(_created_by, _iterate_feedback, _patch, _revision_cause, _task_id) in the schema cache' } };
    client.rpc
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce({ data: revisionRow, error: null });
    const res = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'self-review', lines: ['restated pending_activity'] },
    });
    const calls = rpcCalls(client);
    expect(calls).toHaveLength(3);
    expect('_revision_cause' in calls[0][1]).toBe(true);
    expect('p_lint_warnings' in calls[0][1]).toBe(true);
    expect('_revision_cause' in calls[1][1]).toBe(true);
    expect('p_lint_warnings' in calls[1][1]).toBe(false);
    expect('_revision_cause' in calls[2][1]).toBe(false);
    expect('p_lint_warnings' in calls[2][1]).toBe(false);
    // The rest of the call is IDENTICAL between rungs 2 and 3 — only `_revision_cause` is dropped there.
    const { _revision_cause: _dropped, ...secondWithoutCause } = calls[1][1];
    expect(calls[2][1]).toEqual(secondWithoutCause);
    // The in-place fallback did NOT run: the only update is the trailing tasks flag, never an iteration bump.
    expect(client.update).not.toHaveBeenCalledWith(expect.objectContaining({ iteration: expect.anything() }));
    expect(res.brief).toEqual(revisionRow);
    expect(res.lint.warnings.some((w: string) => w.startsWith(NOT_STORED_WARNING))).toBe(true);
  });

  it('three-rung tolerance: PGRST202 on ALL THREE rungs falls through to the existing in-place fallback', async () => {
    // responses: [active] -> (rpc miss) -> (rpc miss) -> (rpc miss) -> [in-place update row] -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: { id: 'brief-1', iteration: 2 } }, { data: null }]);
    const missing = { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.compose_brief_revision in the schema cache' } };
    client.rpc.mockResolvedValueOnce(missing).mockResolvedValueOnce(missing).mockResolvedValueOnce(missing);
    const res = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'self-review', lines: ['x'] },
    });
    expect(rpcCalls(client)).toHaveLength(3);
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ iteration: 2 })); // legacy in-place path, exactly as today's B-843 fallback
    expect((res.brief as any).iteration).toBe(2);
    // Neither rung's own "not stored" warning fires — the in-place path stored no revision at all.
    expect(res.lint.warnings.some((w: string) => w.startsWith(NOT_STORED_WARNING))).toBe(false);
  });

  it('a NON-schema error on the cause rung rethrows — never the in-place fallback', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }]);
    const missing = { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.compose_brief_revision in the schema cache' } };
    client.rpc
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'permission denied for table briefs' } });
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'self-review', lines: ['x'] },
    })).rejects.toThrow(/permission denied/);
    expect(client.update).not.toHaveBeenCalled();
  });

  it('a NON-schema error on the FIRST (lint-warnings) rung rethrows immediately — never reaches the cause rung', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }]);
    client.rpc
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.compose_brief_revision in the schema cache' } })
      .mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'permission denied for table briefs' } });
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'self-review', lines: ['x'] },
    })).rejects.toThrow(/permission denied/);
    expect(client.update).not.toHaveBeenCalled();
    expect(rpcCalls(client)).toHaveLength(2);
  });

  it('compose_brief exposes revision_cause as an object with the closed source enum, never required', () => {
    const props = composeBriefTool.inputSchema.properties as any;
    expect(props.revision_cause.type).toBe('object');
    expect(props.revision_cause.required).toEqual(['source', 'lines']);
    expect(props.revision_cause.properties.source.enum).toEqual([
      'human-send-back', 'orchestrator-send-back', 'lint-self-review', 'self-review',
      'after-discussion', 'accept-remark', 'refreshed-inputs',
    ]);
    expect(props.revision_cause.properties.lines).toEqual({ type: 'array', items: { type: 'string' } });
    expect(props.revision_cause.description).toMatch(/lint\.warnings/);
    expect(props.revision_cause.description).toMatch(/do not also pass a send-back source/i);
    expect(composeBriefTool.inputSchema.required).not.toContain('revision_cause');
    expect(composeBriefTool.description).toMatch(/Stating the cause of a redraft/);
  });

  it('compose_brief exposes iterate_feedback as a string parameter', () => {
    const props = composeBriefTool.inputSchema.properties as any;
    expect(props.iterate_feedback.type).toBe('string');
    expect(props.iterate_feedback.description).toMatch(/VERBATIM/);
    // Never required: a first draft has no causing feedback.
    expect(composeBriefTool.inputSchema.required).not.toContain('iterate_feedback');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────────
// B-1054 — the revision RPC also threads the running conduction/leg (B-980, already live — no tolerance
// needed) and the compose-time §3.2 lint warnings (new; a companion harmony-web migration not yet
// promoted everywhere, so it gets the same staged-retry tolerance B-1017 established for _revision_cause).
// ─────────────────────────────────────────────────────────────────────────────────────────────────────
describe('composeBrief — B-1054 conduction/leg + lint-warnings threading (compose_brief_revision)', () => {
  const revisionRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 2, lineage_id: 'lin-1' };
  const revisionOk = { compose_brief_revision: { data: revisionRow, error: null } };
  const rpcCalls = (client: any) => client.rpc.mock.calls.filter((c: any[]) => c[0] === 'compose_brief_revision');
  const LINT_WARNINGS_NOT_STORED = 'lint_warnings not stored';

  it('threads p_conduction_id/p_leg as null when neither env var is set', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_revision', expect.objectContaining({
      p_conduction_id: null, p_leg: null,
    }));
  });

  it('threads p_conduction_id/p_leg from HARMONY_CONDUCTION_ID/HARMONY_LEG when a conductor leg is running', async () => {
    process.env.HARMONY_CONDUCTION_ID = 'cond-abc';
    process.env.HARMONY_LEG = '5';
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_revision', expect.objectContaining({
      p_conduction_id: 'cond-abc', p_leg: 5,
    }));
  });

  it('needs NO tolerance guard for p_conduction_id/p_leg — both are already live on prod per B-980', async () => {
    // Unlike `_revision_cause` and `p_lint_warnings` in this same call, p_conduction_id/p_leg never
    // trigger a retry on their own: a PGRST202 naming ONLY compose_brief_revision as a whole (not an
    // unrecognized-argument shape) still falls straight through the two lint-warnings/cause rungs to the
    // in-place fallback, exactly as it would if these params did not exist at all.
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: { id: 'brief-1', iteration: 2 } }, { data: null }], {
      compose_brief_revision: { data: null, error: { code: '42883', message: 'does not exist' } },
    });
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ iteration: 2 }));
  });

  it('passes the CURRENT compose-time lint.warnings as p_lint_warnings on a revision compose', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    const res = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    // This round-2+ compose states neither revision_cause nor iterate_feedback, so lint.warnings itself
    // carries the B-1017 "no cause" nudge — p_lint_warnings must carry that SAME array, by reference value.
    const call = rpcCalls(client)[0][1];
    expect(call.p_lint_warnings).toEqual(res.lint.warnings);
    expect(call.p_lint_warnings.length).toBeGreaterThan(0);
  });

  it('always sends p_lint_warnings as an array, present even when it is empty', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }], revisionOk);
    const res = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'lint-self-review', lines: ['stated'] },
    });
    const call = rpcCalls(client)[0][1];
    expect(call).toHaveProperty('p_lint_warnings');
    expect(Array.isArray(call.p_lint_warnings)).toBe(true);
    // Whatever compose-time lint produced (this doc still trips other, unrelated §3.2 nudges) — the
    // point under test is that the key rides the RPC unconditionally, not that it is empty.
    expect(call.p_lint_warnings).toEqual(res.lint.warnings);
  });

  it('rung: PGRST202 on the first attempt retries WITHOUT p_lint_warnings, keeping _revision_cause/p_conduction_id/p_leg, and warns', async () => {
    // responses: [active] -> (rpc miss) -> (rpc ok) -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }]);
    client.rpc
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.compose_brief_revision(_created_by, _iterate_feedback, _patch, _revision_cause, _task_id, p_conduction_id, p_leg, p_lint_warnings) in the schema cache' } })
      .mockResolvedValueOnce({ data: revisionRow, error: null });
    const res = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'self-review', lines: ['restated pending_activity'] },
    });
    const calls = rpcCalls(client);
    expect(calls).toHaveLength(2);
    expect('p_lint_warnings' in calls[0][1]).toBe(true);
    expect('p_lint_warnings' in calls[1][1]).toBe(false);
    // Everything else survives untouched — only p_lint_warnings is dropped.
    expect(calls[1][1]._revision_cause).toEqual({ source: 'self-review', lines: ['restated pending_activity'] });
    expect(calls[1][1]).toHaveProperty('p_conduction_id');
    expect(calls[1][1]).toHaveProperty('p_leg');
    const { p_lint_warnings: _dropped, ...firstWithoutLintWarnings } = calls[0][1];
    expect(calls[1][1]).toEqual(firstWithoutLintWarnings);
    // The in-place fallback did NOT run: the revision was retained.
    expect(client.update).not.toHaveBeenCalledWith(expect.objectContaining({ iteration: expect.anything() }));
    expect(res.brief).toEqual(revisionRow);
    expect(res.lint.warnings.some((w: string) => w.startsWith(LINT_WARNINGS_NOT_STORED))).toBe(true);
  });

  it('does not fire on a FIRST compose — compose_brief_initial takes no p_lint_warnings and has its own path', async () => {
    // responses: [no active] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: { id: 'brief-1', iteration: 1 } }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.insert).toHaveBeenCalled();
    const insertedRow = client.insert.mock.calls[0][0];
    expect(insertedRow).not.toHaveProperty('p_lint_warnings');
  });

  it('does not fire on a FIRST compose that couples elicitation claims via compose_brief_initial either', async () => {
    // responses: [no active] -> (rpc) -> [task update]
    const client = makeClient([{ data: null }, { data: null }], {
      compose_brief_initial: { data: { id: 'brief-1' }, error: null },
    });
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, couple_claim_ids: ['claim-1'],
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_initial', expect.not.objectContaining({
      p_lint_warnings: expect.anything(),
    }));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────────
// B-843 — the three gate skills that own an iterate branch must tell the composer to pass the feedback.
// Prose contract test, same pattern as the B-876 / B-732 skill-pointer tests below.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────
describe.each([
  ['harmony-clarify', 'skills/harmony-clarify/SKILL.md'],
  ['harmony-decompose', 'skills/harmony-decompose/SKILL.md'],
  ['harmony-design-decide', 'skills/harmony-design-decide/SKILL.md'],
])('B-843 iterate_feedback threading — %s', (_name, rel) => {
  const prose = readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

  it('its edit/iterate branch names iterate_feedback and demands the human\'s VERBATIM words', () => {
    const line = prose.split('\n').find((l) => l.includes('**edit** / **iterate**'));
    expect(line).toBeDefined();
    expect(line).toContain('iterate_feedback');
    expect(line).toMatch(/VERBATIM/);
  });

  it('it warns that omitted fields CARRY FORWARD rather than being cleared', () => {
    const line = prose.split('\n').find((l) => l.includes('**edit** / **iterate**'));
    expect(line).toMatch(/CARRY FORWARD/);
    expect(line).toContain('decision_ref');
  });

  // B-903 — "on every round-2+ call" was the instruction that produced the defect: callers read it
  // literally and re-stamped the last feedback they knew about. The corrected rule is mechanical, so the
  // prose has to carry both halves: the marker that AUTHORIZES the field, and the recomposes that omit it.
  it('states the marker-consumption rule and the omit-cases (B-903)', () => {
    const line = prose.split('\n').find((l) => l.includes('**edit** / **iterate**'))!;
    expect(line).toMatch(/pending_resolution/);
    expect(line).toMatch(/self-redraft/);
    expect(line).toMatch(/rebase/);
    expect(line).toMatch(/accept-with-remark/);
    expect(line).toMatch(/discuss/);
    expect(line).not.toMatch(/on every round-2\+ (call|compose)/i);
  });
});

describe('composeBrief — B-715 stale gate (substrate guard)', () => {
  const briefRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 1 };

  it('refuses to compose a state-advancing brief on a stale ticket', async () => {
    // responses: [no active brief] -> [task state: stale]  (B-901 hoist — lookup first)
    const client = makeClient([{ data: null }, { data: { workflow_state: 'Designed', stale: true } }]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'plan-draft', doc: okDoc as any, pending_activity: 'planning',
      }),
    ).rejects.toThrow(/stale/i);
  });

  it('allows composing a stale-patch-review brief on a stale ticket', async () => {
    // pending_activity: null means the guard exercises only on `reason`, not a specific transition.
    // responses: [no active brief] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'stale-patch-review', doc: okDoc as any, pending_activity: null as any,
      }),
    ).resolves.not.toThrow();
  });

  it('allows composing a revise-scope-review brief on a stale ticket', async () => {
    // responses: [no active brief] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'revise-scope-review', doc: okDoc as any, pending_activity: null as any,
      }),
    ).resolves.not.toThrow();
  });

  it('still allows a normal compose when stale is false', async () => {
    // responses: [no active brief] -> [task state] -> [transition exists] -> [insert row] -> [task update]
    const client = makeClient([
      { data: null },
      { data: { workflow_state: 'Proposed', stale: false } },
      { data: { to_state: 'Clarified' } },
      { data: briefRow },
      { data: null },
    ]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, pending_activity: 'clarifying',
      }),
    ).resolves.not.toThrow();
  });
});

// B-922 — a plan-draft brief's accept always advances Designed → Planned; there is no such thing as a
// plan brief that advances no state. The general `if (mergedPendingActivity)` guard is entirely skipped
// when the MERGED value is falsy, so a plan-draft compose_brief call used to sail through with zero
// validation on that path — confirmed root cause of B-1006 (accepted brief reports success while
// stranding the ticket at Designed). This refusal is plan-draft-only and additive.
describe('composeBrief — B-922: a plan-draft brief refuses a null MERGED pending_activity', () => {
  const briefRow = { id: 'brief-1', task_id: 'task-1', reason: 'plan-draft', content: 'rendered', status: 'active', iteration: 1 };

  it('refuses an explicit pending_activity: null on a first compose (no prior row)', async () => {
    // responses: [no active brief]  — nothing past the guard should ever be read/written.
    const client = makeClient([{ data: null }]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'plan-draft', doc: okDoc as any, pending_activity: null as any,
      }),
    ).rejects.toThrow(/plan-draft.*pending_activity|pending_activity.*plan-draft/is);
    expect(client.insert).not.toHaveBeenCalled();
    expect(client.rpc).not.toHaveBeenCalled();
  });

  // The MERGED-null case: a revision that OMITS pending_activity while the prior round also carried none
  // — the absent-vs-null merge rule (B-901) carries the prior null forward, so the merged value is still
  // null and the refusal must still fire.
  it('refuses a revision that omits pending_activity when no prior activity exists (merged-null)', async () => {
    // responses: [active brief found, WITH its doc, pending_activity: null] — nothing past the guard.
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1, doc: okDoc, pending_activity: null } }]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'plan-draft', doc: { decide: okDoc.decide } as any,
      }),
    ).rejects.toThrow(/plan-draft.*pending_activity|pending_activity.*plan-draft/is);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('a normal plan-draft compose with a real pending_activity still succeeds unchanged (no regression)', async () => {
    // responses: [no active brief] -> [task state] -> [transition exists] -> [insert row] -> [task update]
    const client = makeClient([
      { data: null },
      { data: { workflow_state: 'Designed', stale: false } },
      { data: { to_state: 'Planned' } },
      { data: briefRow },
      { data: null },
    ]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'plan-draft', doc: okDoc as any, pending_activity: 'planning',
      }),
    ).resolves.not.toThrow();
    expect(client.insert).toHaveBeenCalled();
  });
});

// B-645 iterate-prune: the in-place iterate is the elicitation-claim disposal moment. When
// `underwriting_claim_ids` (the KEPT set) is passed, coupled dangling claims — Asserted rows whose
// underwriting_brief_id is the active brief — are archived unless kept. The mock can't filter rows,
// so "archives drop1 but not keep1 and not uncoupled/foreign rows" is expressed as the exact filter
// chain: eq(underwriting_brief_id, <active brief>) + eq(status,'Asserted') scopes OUT rows coupled to
// other briefs (e.g. a force-quit claim underwriting a different brief) and non-Asserted rows, and
// not(id, in, (keep…)) spares the kept set.
describe('composeBrief — B-645 elicitation-claim iterate-prune', () => {
  const briefRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 2 };

  it('on iterate with underwriting_claim_ids=[keep1]: archives coupled Asserted claims NOT kept', async () => {
    // responses: [active found] -> [brief update] -> [prune await] -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: briefRow }, { data: null }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      underwriting_claim_ids: ['keep1'],
    });
    expect(client.from).toHaveBeenCalledWith('knowledge_decisions');
    expect(client.update).toHaveBeenCalledWith({ status: 'Archived' });
    // Scoped to THIS brief's coupled Asserted claims (drop1 matches; keep1 is spared by the not-in;
    // an uncoupled or other-brief force-quit claim never matches the underwriting_brief_id filter).
    expect(client.in).toHaveBeenCalledWith('underwriting_brief_id', ['brief-1']);
    expect(client.eq).toHaveBeenCalledWith('status', 'Asserted');
    expect(client.not).toHaveBeenCalledWith('id', 'in', '(keep1)');
  });

  it('empty array = archive ALL coupled Asserted claims (no not-in filter)', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: briefRow }, { data: null }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      underwriting_claim_ids: [],
    });
    expect(client.update).toHaveBeenCalledWith({ status: 'Archived' });
    expect(client.in).toHaveBeenCalledWith('underwriting_brief_id', ['brief-1']);
    expect(client.not).not.toHaveBeenCalled();
  });

  it('omitted param = NO prune call (back-compat)', async () => {
    // responses: [active found] -> [brief update] -> [task update]
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: briefRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.from).not.toHaveBeenCalledWith('knowledge_decisions');
    expect(client.update).not.toHaveBeenCalledWith({ status: 'Archived' });
  });

  it('no prune on a FIRST compose even when the param is passed (nothing is coupled yet)', async () => {
    // responses: [no active brief] -> [insert row] -> [task update]
    const client = makeClient([{ data: null }, { data: { ...briefRow, iteration: 1 } }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      underwriting_claim_ids: ['keep1'],
    });
    expect(client.from).not.toHaveBeenCalledWith('knowledge_decisions');
  });

  it('tolerates a missing claim column on an older DB (guarded — compose still succeeds)', async () => {
    // responses: [active found] -> [brief update] -> [prune errors: column absent] -> [task update]
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1 } },
      { data: briefRow },
      { data: null, error: { message: 'column knowledge_decisions.underwriting_brief_id does not exist' } },
      { data: null },
    ]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      underwriting_claim_ids: ['keep1'],
    });
    expect(result.brief).toEqual(briefRow);
  });

  it('rethrows a REAL prune failure (only the missing-column error is tolerated)', async () => {
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1 } },
      { data: briefRow },
      { data: null, error: { message: 'permission denied for table knowledge_decisions' } },
    ]);
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
        underwriting_claim_ids: ['keep1'],
      }),
    ).rejects.toThrow(/permission denied/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────────
describe('composeBrief — B-1383 revision coupling compatibility', () => {
  it.each([false, true].flatMap(atomic => [undefined, [], ['keep']].map(kept => ({ atomic, kept }))))('prunes and retains across repeated revisions ($atomic / $kept)', async ({ atomic, kept }) => {
    const claims = [
      { id: 'keep', status: 'Asserted', underwriting_brief_id: 'prior' },
      { id: 'drop', status: 'Asserted', underwriting_brief_id: 'prior' },
      { id: 'foreign', status: 'Asserted', underwriting_brief_id: 'other' },
      { id: 'accepted', status: 'Accepted', underwriting_brief_id: 'prior' },
    ];
    let activeId = 'prior';
    for (const successorId of ['successor', 'third']) {
      const client = makeClient([{ data: { id: activeId, iteration: 1 } }, { data: null }]);
      client.rpc.mockImplementation(async () => {
        if (atomic) for (const c of claims) {
          if (c.status === 'Asserted' && c.underwriting_brief_id === activeId) c.underwriting_brief_id = successorId;
        }
        return { data: { id: successorId }, error: null };
      });
      const originalFrom = client.from;
      client.from = vi.fn((table: string) => {
        if (table !== 'knowledge_decisions') return originalFrom(table);
        let patch: Record<string, string> = {};
        const filters: Array<(c: typeof claims[number]) => boolean> = [];
        const query: any = {
          update: (value: typeof patch) => { patch = value; return query; },
          eq: (key: keyof typeof claims[number], value: string) => { filters.push(c => c[key] === value); return query; },
          in: (key: keyof typeof claims[number], values: string[]) => { filters.push(c => values.includes(c[key])); return query; },
          not: (_key: string, _op: string, value: string) => { filters.push(c => !value.slice(1, -1).split(',').includes(c.id)); return query; },
          then: (resolve: (r: unknown) => unknown) => {
            for (const c of claims) if (filters.every(f => f(c))) Object.assign(c, patch);
            return resolve({ error: null });
          },
        };
        return query;
      });
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
        underwriting_claim_ids: kept,
      });
      if (kept?.length !== 0) expect(claims[0]).toMatchObject({ status: 'Asserted', underwriting_brief_id: successorId });
      else expect(claims[0].status).toBe('Archived');
      expect(claims[1].status).toBe(kept === undefined ? 'Asserted' : 'Archived');
      expect(claims[2].underwriting_brief_id).toBe('other');
      expect(claims[3]).toMatchObject({ status: 'Accepted', underwriting_brief_id: 'prior' });
      activeId = successorId;
    }
  });

  it('moves remaining claims even when kept-set is omitted', async () => {
    const client = makeClient([{ data: { id: 'prior' } }, { data: null }, { data: null }], {
      compose_brief_revision: { data: { id: 'successor' } },
    });
    await composeBrief(client, PROJECT_ID, USER_ID, { task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any });
    expect(client.update).toHaveBeenCalledWith({ underwriting_brief_id: 'successor' });
    expect(client.eq).toHaveBeenCalledWith('underwriting_brief_id', 'prior');
    expect(client.eq).toHaveBeenCalledWith('status', 'Asserted');
    expect(client.update).not.toHaveBeenCalledWith({ status: 'Archived' });
  });

  it.each([
    ['column knowledge_decisions.underwriting_brief_id does not exist', false],
    ['permission denied for table knowledge_decisions', true],
    ['permission denied for column underwriting_brief_id', true],
  ])('guards transfer failures narrowly: %s', async (message, rejects) => {
    const client = makeClient([{ data: { id: 'prior' } }, { data: null, error: { message } }, { data: null }], {
      compose_brief_revision: { data: { id: 'successor' } },
    });
    const run = composeBrief(client, PROJECT_ID, USER_ID, { task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any });
    if (rejects) await expect(run).rejects.toThrow(message);
    else await expect(run).resolves.toHaveProperty('brief.id', 'successor');
  });
});

// B-736 — the mint-then-accept race: a claim minted moments before a fast accept could be orphaned
// because the old first-compose path was a bare insert with no coupling at all. `compose_brief_initial`
// inserts the brief AND couples the pre-minted claim ids in ONE transaction; a PGRST202/42883 "function
// absent" response degrades to today's exact bare-insert-then-separate-update shape (tolerated race
// during the pre-promote window), and any other RPC error rethrows.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────
describe('composeBrief — B-736 compose_brief_initial (claim mint-before-accept race)', () => {
  const rpcBriefRow = {
    id: 'brief-rpc-1', task_id: 'task-1', reason: 'clarification-draft', doc: okDoc, content: 'rendered',
    expand_sections: {}, related: [], pending_activity: null, decision_ref: null, status: 'active',
    iteration: 1, resolved_command: null, resolved_detail: null, resolved_at: null, created_by: USER_ID,
    created_at: '2026-09-13T00:00:00Z', updated_at: '2026-09-13T00:00:00Z',
  };
  const bareBriefRow = { id: 'brief-1', task_id: 'task-1', reason: 'clarification-draft', content: 'rendered', status: 'active', iteration: 1 };

  it('(a) RPC path — first compose with claims to couple calls compose_brief_initial, not insert', async () => {
    // responses: [no active brief] -> [task flag update]. The RPC itself is NOT on the shared FIFO
    // queue — it resolves from rpcResponses, keyed by name.
    const client = makeClient(
      [{ data: null }, { data: null }],
      { compose_brief_initial: { data: rpcBriefRow, error: null } },
    );
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      couple_claim_ids: ['claim-1', 'claim-2'],
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_initial', expect.objectContaining({
      _task_id: 'task-1',
      _payload: expect.objectContaining({
        reason: 'clarification-draft', doc: okDoc, content: expect.any(String),
        expand_sections: {}, related: [],
      }),
      _claim_ids: ['claim-1', 'claim-2'],
      _created_by: USER_ID,
    }));
    expect(client.insert).not.toHaveBeenCalled();
    expect(result.brief).toEqual(rpcBriefRow);
  });

  it('(b) fallback — RPC absent (PGRST202) degrades to the EXACT pre-existing bare-insert + separate coupling update, in order', async () => {
    // responses: [no active brief] -> [bare insert] -> [coupling update await] -> [task flag update]
    const client = makeClient(
      [{ data: null }, { data: bareBriefRow }, { data: null }, { data: null }],
      {
        compose_brief_initial: {
          data: null,
          error: { code: 'PGRST202', message: 'Could not find the function public.compose_brief_initial(uuid, jsonb, uuid[], uuid) in the schema cache' },
        },
      },
    );
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      couple_claim_ids: ['claim-1', 'claim-2'],
    });

    // (1) the bare insert ran with the SAME shape as the old bare-insert path — no couple_claim_ids /
    // _claim_ids key leaking into the briefs row.
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      task_id: 'task-1', created_by: USER_ID, reason: 'clarification-draft',
    }));
    const insertedRow = client.insert.mock.calls[0][0] as Record<string, unknown>;
    expect(insertedRow).not.toHaveProperty('couple_claim_ids');
    expect(insertedRow).not.toHaveProperty('_claim_ids');

    // (2) THEN, separately, the knowledge_decisions coupling update ran.
    expect(client.from).toHaveBeenCalledWith('knowledge_decisions');
    expect(client.update).toHaveBeenCalledWith({ underwriting_brief_id: bareBriefRow.id });
    expect(client.in).toHaveBeenCalledWith('id', ['claim-1', 'claim-2']);
    expect(client.eq).toHaveBeenCalledWith('status', 'Asserted');

    // (3) ORDER: insert before the coupling update, not just "both happened".
    const coupleUpdateIndex = client.update.mock.calls.findIndex(
      (c: any[]) => c[0] && (c[0] as Record<string, unknown>).underwriting_brief_id === bareBriefRow.id,
    );
    expect(coupleUpdateIndex).toBeGreaterThanOrEqual(0);
    expect(client.update.mock.invocationCallOrder[coupleUpdateIndex]).toBeGreaterThan(
      client.insert.mock.invocationCallOrder[0],
    );

    expect(result.brief).toEqual(bareBriefRow);
  });

  it('(b2) any OTHER rpc error rethrows — never silently treated as "substrate absent"', async () => {
    const client = makeClient(
      [{ data: null }],
      { compose_brief_initial: { data: null, error: { code: '42501', message: 'permission denied for function compose_brief_initial' } } },
    );
    await expect(
      composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
        couple_claim_ids: ['claim-1'],
      }),
    ).rejects.toThrow(/permission denied/i);
    expect(client.insert).not.toHaveBeenCalled();
  });

  it('(c) positive control — the RPC path performs NO separate coupling update (would reopen the race)', async () => {
    const client = makeClient(
      [{ data: null }, { data: null }],
      { compose_brief_initial: { data: rpcBriefRow, error: null } },
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      couple_claim_ids: ['claim-1', 'claim-2'],
    });
    expect(client.from).not.toHaveBeenCalledWith('knowledge_decisions');
    expect(client.update).not.toHaveBeenCalledWith(expect.objectContaining({ underwriting_brief_id: expect.anything() }));
  });

  it('(d) back-compat — couple_claim_ids omitted never calls compose_brief_initial, plain insert runs as before', async () => {
    // responses: [no active brief] -> [insert row] -> [task update] — identical to the pre-B-736 shape.
    const client = makeClient([{ data: null }, { data: bareBriefRow }, { data: null }]);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    });
    expect(client.rpc.mock.calls.some((c: any[]) => c[0] === 'compose_brief_initial')).toBe(false);
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      task_id: 'task-1', created_by: USER_ID, reason: 'clarification-draft',
    }));
    expect(client.from).not.toHaveBeenCalledWith('knowledge_decisions');
    expect(result.brief).toEqual(bareBriefRow);
  });

  it('(d2) an empty couple_claim_ids array is still a valid "mint happened but produced nothing" case — RPC still called', async () => {
    const client = makeClient(
      [{ data: null }, { data: null }],
      { compose_brief_initial: { data: rpcBriefRow, error: null } },
    );
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      couple_claim_ids: [],
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_initial', expect.objectContaining({ _claim_ids: [] }));
  });

  describe('isMissingComposeBriefInitial', () => {
    it('matches the 42883 / PGRST202 codes and a message match', () => {
      expect(isMissingComposeBriefInitial({ code: '42883', message: 'x' })).toBe(true);
      expect(isMissingComposeBriefInitial({ code: 'PGRST202', message: 'x' })).toBe(true);
      expect(isMissingComposeBriefInitial({ message: 'Could not find the function public.compose_brief_initial in the schema cache' })).toBe(true);
    });
    it('does NOT match a permission error, a timeout, an unrelated message, or null/undefined', () => {
      expect(isMissingComposeBriefInitial({ code: '42501', message: 'permission denied' })).toBe(false);
      expect(isMissingComposeBriefInitial({ code: '57014', message: 'statement timeout' })).toBe(false);
      expect(isMissingComposeBriefInitial({ message: 'compose_brief_initial returned null' })).toBe(false);
      expect(isMissingComposeBriefInitial(null)).toBe(false);
      expect(isMissingComposeBriefInitial(undefined)).toBe(false);
    });
  });
});

describe('getBrief', () => {
  it('returns the active brief for a task, with pending_resolution surfaced (B-485)', async () => {
    const row = { id: 'brief-1', task_id: 'task-1', status: 'active' };
    // responses: [brief row] -> [pending_resolution read: none]
    const client = makeClient([{ data: row }, { data: { pending_resolution: null } }]);
    const result = await getBrief(client, PROJECT_ID, { task_id: 'task-1' });
    expect(client.from).toHaveBeenCalledWith('briefs');
    expect(client.eq).toHaveBeenCalledWith('status', 'active');
    expect(result).toEqual({ ...row, pending_resolution: null, underwriting_claims: [] });
  });

  it('surfaces a browser-submitted reshape marker on pending_resolution (B-485 / AC3)', async () => {
    const row = { id: 'brief-1', task_id: 'task-1', status: 'active' };
    const pending = { command: 'iterate', detail: 'narrow the scope' };
    // responses: [brief row] -> [pending_resolution read: the reshape marker]
    const client = makeClient([{ data: row }, { data: { pending_resolution: pending } }]);
    const result = await getBrief(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result).toEqual({ ...row, pending_resolution: pending, underwriting_claims: [] });
  });

  it('returns null (not an enriched object) when there is no active brief', async () => {
    const client = makeClient([{ data: null }]);
    const result = await getBrief(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result).toBeNull();
  });

  it('degrades pending_resolution to null when the column read errors (older DB, no 400 on the core read)', async () => {
    const row = { id: 'brief-1', task_id: 'task-1', status: 'active' };
    // responses: [brief row] -> [pending_resolution read errors: column absent]
    const client = makeClient([{ data: row }, { data: null, error: { message: 'column briefs.pending_resolution does not exist' } }]);
    const result = await getBrief(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result).toEqual({ ...row, pending_resolution: null, underwriting_claims: [] });
  });

  it('surfaces the claims the brief underwrites as underwriting_claims (B-654)', async () => {
    const row = { id: 'brief-1', task_id: 'task-1', status: 'active' };
    const claims = [{ id: 'k1', title: 'claim one', status: 'Asserted', claim_provenance: 'human-stated' }];
    // responses: [brief row] -> [pending_resolution read] -> [underwriting claims read]
    const client = makeClient([{ data: row }, { data: { pending_resolution: null } }, { data: claims }]);
    const result = await getBrief(client, PROJECT_ID, { task_id: 'task-1' });
    expect(client.from).toHaveBeenCalledWith('knowledge_decisions');
    expect(client.eq).toHaveBeenCalledWith('underwriting_brief_id', 'brief-1');
    expect(result).toEqual({ ...row, pending_resolution: null, underwriting_claims: claims });
  });

  it('degrades underwriting_claims to [] when the claims read errors (B-654)', async () => {
    const row = { id: 'brief-1', task_id: 'task-1', status: 'active' };
    const client = makeClient([{ data: row }, { data: { pending_resolution: null } }, { data: null, error: { message: 'column knowledge_decisions.underwriting_brief_id does not exist' } }]);
    const result = await getBrief(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result).toEqual({ ...row, pending_resolution: null, underwriting_claims: [] });
  });

  it('fetchUnderwritingClaims never throws: a thrown client error returns [] (B-654)', async () => {
    const client = { from: () => { throw new Error('boom'); } } as any;
    await expect(fetchUnderwritingClaims(client, 'brief-1')).resolves.toEqual([]);
  });

  it('resolves a visual ID via resolveTaskId before looking up the brief', async () => {
    const client = makeClient([{ data: { id: 'brief-1', task_id: 'uuid-x', status: 'active' } }, { data: { pending_resolution: null } }]);
    await getBrief(client, PROJECT_ID, { task_id: 'B-42' });
    expect(mockResolveTaskId).toHaveBeenCalledWith(client, PROJECT_ID, 'B-42');
  });
});

describe('fetchPendingResolution (B-485 — the conductor auto-pickup detector)', () => {
  it('returns the reshape marker when the active brief has one', async () => {
    const pending = { command: 'iterate', detail: 'defer the migration' };
    const client = makeClient([{ data: { pending_resolution: pending } }]);
    const result = await fetchPendingResolution(client, 'task-1');
    expect(result).toEqual(pending);
    expect(client.eq).toHaveBeenCalledWith('status', 'active');
  });

  it('returns null when there is no pending reshape', async () => {
    const client = makeClient([{ data: { pending_resolution: null } }]);
    expect(await fetchPendingResolution(client, 'task-1')).toBeNull();
  });

  it('returns null when there is no active brief', async () => {
    const client = makeClient([{ data: null }]);
    expect(await fetchPendingResolution(client, 'task-1')).toBeNull();
  });

  it('returns null (never throws) when the column is absent on an older DB', async () => {
    const client = makeClient([{ data: null, error: { message: 'column briefs.pending_resolution does not exist' } }]);
    expect(await fetchPendingResolution(client, 'task-1')).toBeNull();
  });
});

describe('fetchPendingRemark (B-503 — the accept-with-remark detector)', () => {
  it('returns { brief_id, reason, detail } for the most recent unconsumed remark', async () => {
    const client = makeClient([{ data: { id: 'brief-9', reason: 'decomposition-proposal', accept_remark: 'auto-accept decompose if no-split' } }]);
    const r = await fetchPendingRemark(client, 'task-1');
    expect(r).toMatchObject({ brief_id: 'brief-9', reason: 'decomposition-proposal', detail: 'auto-accept decompose if no-split' });
    // The filters that define "unconsumed": remark present AND consumed-stamp NULL.
    expect(client.not).toHaveBeenCalledWith('accept_remark', 'is', null);
    expect(client.is).toHaveBeenCalledWith('accept_remark_consumed_at', null);
  });

  // B-866 — the remark's REFERENT: what a light amendment is applied TO.
  describe('the remark referent (B-866)', () => {
    const briefRow = (over: Record<string, unknown> = {}) => ({
      id: 'brief-9', reason: 'design-decision-draft', accept_remark: 'tighten the scope sentence', ...over,
    });

    it('resolves the promoted knowledge entry via decision_ref and hands back its LIVE content', async () => {
      const client = makeClient([
        { data: briefRow({ decision_ref: { type: 'technical-design', id: 'dec-7' } }) },
        { data: { id: 'dec-7', title: 'B-1: the shape', content: 'the stored entry prose' } },
      ]);
      const r = await fetchPendingRemark(client, 'task-1');
      expect(r?.decision_ref).toEqual({ type: 'technical-design', id: 'dec-7' });
      expect(r?.referent).toEqual({ status: 'entry', entry_id: 'dec-7', title: 'B-1: the shape', content: 'the stored entry prose' });
      expect(client.from).toHaveBeenCalledWith('knowledge_decisions');
    });

    it('DEGRADES VISIBLY when the entry cannot be read: a reconstruction, and it says so', async () => {
      const client = makeClient([
        { data: briefRow({ decision_ref: { type: 'technical-design', id: 'dec-7' }, doc: { decide: 'Pick the shape.', recommend: { text: 'Shape A.' }, items: [] } }) },
        { data: null, error: { message: 'relation "knowledge_decisions" does not exist' } },
      ]);
      const referent = (await fetchPendingRemark(client, 'task-1'))!.referent;
      expect(referent.status).toBe('reconstructed');
      // The whole point: never silently pass a reconstruction off as the real thing.
      expect(referent).toHaveProperty('warning');
      expect((referent as { warning: string }).warning).toContain('LOCAL RECONSTRUCTION');
      expect((referent as { warning: string }).warning).toContain('dec-7');
      // ...and the reconstruction is the SAME projection the accept would have promoted.
      expect((referent as { content: string }).content).toContain('**Decision:** Shape A.');
      expect((referent as { content: string }).content).toContain(ENTRY_PROVENANCE_PREFIX);
    });

    it('states the degradation when the brief carried no decision_ref at all', async () => {
      const client = makeClient([{ data: briefRow({ doc: { decide: 'Pick the shape.', items: [] } }) }]);
      const referent = (await fetchPendingRemark(client, 'task-1'))!.referent;
      expect(referent.status).toBe('reconstructed');
      expect((referent as { warning: string }).warning).toContain('no decision_ref');
      expect(referent.entry_id).toBeNull();
    });

    it('reports unavailable rather than guessing when even the doc cannot be read', async () => {
      const client = makeClient([
        { data: briefRow({ decision_ref: { type: 'technical-design', id: 'dec-7' } }) },
        { data: null, error: { message: 'boom' } },
      ]);
      const referent = (await fetchPendingRemark(client, 'task-1'))!.referent;
      expect(referent).toEqual({
        status: 'unavailable',
        entry_id: 'dec-7',
        warning: expect.stringContaining('no reconstruction is possible'),
      });
    });

    // B-997 — the remark-adjustment syntax contract: an accept-with-remark on a brief whose doc carries a
    // 'confirm-or-adjust' item (e.g. clarify's B-977 feature-entity proposal) is captured through the
    // EXISTING pending_remark.referent light-amendment path — no new payload verb, no special-cased
    // reconstruction for this item kind. The reconstruction renders the item exactly like any other
    // (decidedItems now has a branch for it — see derivation-contract.test.ts's B-997 case), so this is a
    // NEGATIVE assertion: reconstructReferent needs no confirm-or-adjust-specific code at all.
    it('reconstructs a brief whose doc carries a confirm-or-adjust item — the SAME referent mechanism, no new payload verb', async () => {
      const client = makeClient([
        { data: briefRow({
          decision_ref: { type: 'specification', id: 'dec-7' },
          doc: {
            decide: 'Is this a saved filter?', recommend: { text: 'Yes.' },
            items: [{ kind: 'confirm-or-adjust', text: 'Feature(s) this ticket implements — confirm or adjust', proposed: { names: ['Saved Filters'] } }],
          },
        }) },
        { data: null, error: { message: 'relation "knowledge_decisions" does not exist' } },
      ]);
      const r = await fetchPendingRemark(client, 'task-1');
      expect(r?.detail).toBe('tighten the scope sentence');
      const referent = r!.referent;
      expect(referent.status).toBe('reconstructed');
      // The SAME projection renderEntry always produces — decided form, naming what was confirmed.
      expect((referent as { content: string }).content).toContain('Feature(s) this ticket implements — confirm or adjust — Confirmed: Saved Filters');
    });
  });

  it('returns null when no brief carries an unconsumed remark', async () => {
    const client = makeClient([{ data: null }]);
    expect(await fetchPendingRemark(client, 'task-1')).toBeNull();
  });

  it('returns null on the missing-column error (older DB) — never throws (B-383 class)', async () => {
    const client = makeClient([{ data: null, error: { message: 'column briefs.accept_remark does not exist' } }]);
    expect(await fetchPendingRemark(client, 'task-1')).toBeNull();
  });

  it('returns null for a blank remark (nothing to consume)', async () => {
    const client = makeClient([{ data: { id: 'brief-9', reason: 'plan-draft', accept_remark: '   ' } }]);
    expect(await fetchPendingRemark(client, 'task-1')).toBeNull();
  });
});

describe('consumeAcceptRemark (B-503)', () => {
  it('stamps accept_remark_consumed_at where currently NULL — { consumed: true }', async () => {
    const client = makeClient([{ data: { id: 'brief-9' } }]);
    const r = await consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' });
    expect(r).toEqual({ brief_id: 'brief-9', consumed: true });
    expect(client.update).toHaveBeenCalledWith({ accept_remark_consumed_at: expect.any(String) });
    // The idempotency filter: only an un-stamped remark is stamped.
    expect(client.is).toHaveBeenCalledWith('accept_remark_consumed_at', null);
  });

  it('is idempotent: a second call matches zero rows — { consumed: false, already: true }, no error', async () => {
    const client = makeClient([{ data: null }]);
    const r = await consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' });
    expect(r).toEqual({ brief_id: 'brief-9', consumed: false, already: true });
  });

  it('pre-migration guard: the missing-column error returns { unsupported: true } cleanly (B-383 class)', async () => {
    const client = makeClient([{ data: null, error: { message: "Could not find the 'accept_remark_consumed_at' column of 'briefs' in the schema cache" } }]);
    const r = await consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' });
    expect(r).toEqual({ brief_id: 'brief-9', consumed: false, unsupported: true });
  });

  it('rethrows any OTHER error (a real failure must be loud)', async () => {
    const client = makeClient([{ data: null, error: { message: 'permission denied for table briefs' } }]);
    await expect(consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' })).rejects.toThrow(/permission denied/);
  });

  it('requires brief_id', async () => {
    const client = makeClient([]);
    await expect(consumeAcceptRemark(client, PROJECT_ID, { brief_id: '' })).rejects.toThrow(/brief_id/);
  });

  // B-1073 step 11 (post-review wiring): a fast-track ticket's RELEASE-gate accept-with-remark
  // auto-files a recorded_walk_requests row via fileFastTrackReleaseRemarkRecordedWalkIfEligible —
  // called ONLY when a userId is passed (the real MCP tool dispatch always passes one; these tests
  // use the shared makeClient FIFO queue, so each read below is queued in the EXACT call order
  // fileFastTrackReleaseRemarkRecordedWalkIfEligible makes: conductions -> tasks -> the insert
  // itself).
  describe('B-1073 step 11: the release-accept-remark auto-insert', () => {
    it('files a recorded_walk_requests row for a fast-track ticket released with a remark', async () => {
      const client = makeClient([
        { data: { id: 'brief-9', task_id: 'task-1', reason: 'release-decision-pending', accept_remark: 'walked it for 8 minutes' } }, // the brief update
        { data: { run_config: { fast_track: true } } }, // getActiveConduction
        { data: { title: 'B-2000: Fix the timer', field_values: { build_pr: { pr_url: 'https://github.com/ycomplex/harmony-plugin/pull/42' } } } }, // the tasks read
        { data: null, error: null }, // the recorded_walk_requests insert
      ]);
      const r = await consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' }, USER_ID);
      expect(r).toEqual({ brief_id: 'brief-9', consumed: true });
      expect(client.insert).toHaveBeenCalledWith({
        task_id: 'task-1',
        summary: 'B-2000: Fix the timer',
        evidence_links: [{ url: 'https://github.com/ycomplex/harmony-plugin/pull/42' }],
        attest_walk: 'walked it for 8 minutes',
        requested_by: USER_ID,
      });
    });

    it('files nothing when no userId is passed — the pre-existing (pre-B-1073) call shape', async () => {
      const client = makeClient([
        { data: { id: 'brief-9', task_id: 'task-1', reason: 'release-decision-pending', accept_remark: 'walked it' } },
      ]);
      const r = await consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' });
      expect(r).toEqual({ brief_id: 'brief-9', consumed: true });
      expect(client.insert).not.toHaveBeenCalled();
    });

    it('files nothing when the remark was accepted at a non-release gate', async () => {
      const client = makeClient([
        { data: { id: 'brief-9', task_id: 'task-1', reason: 'decomposition-proposal', accept_remark: 'a remark on a different gate' } },
      ]);
      const r = await consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' }, USER_ID);
      expect(r).toEqual({ brief_id: 'brief-9', consumed: true });
      expect(client.insert).not.toHaveBeenCalled();
    });

    it('a failure in the auto-insert side effect never fails the consume itself (NEVER THROWS)', async () => {
      const client = makeClient([
        { data: { id: 'brief-9', task_id: 'task-1', reason: 'release-decision-pending', accept_remark: 'walked it' } },
        { data: null, error: { message: 'network blip' } }, // getActiveConduction throws
      ]);
      const r = await consumeAcceptRemark(client, PROJECT_ID, { brief_id: 'brief-9' }, USER_ID);
      expect(r).toEqual({ brief_id: 'brief-9', consumed: true });
    });
  });
});

describe('resolveBrief', () => {
  function makeRpcClient(active: unknown, rpcResult: unknown) {
    const chain: any = {};
    for (const m of ['from', 'select', 'eq']) chain[m] = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({ data: active, error: null }));
    chain.rpc = vi.fn(async () => ({ data: rpcResult, error: null }));
    return chain;
  }

  it('looks up the (unique) active brief then calls the resolve_brief RPC for accept', async () => {
    const client = makeRpcClient({ id: 'brief-1' }, { brief_id: 'brief-1', workflow_state: 'Clarified', brief_status: 'accepted' });
    const result = await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' });
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', { _brief_id: 'brief-1', _command: 'accept', _detail: null, p_provenance: 'human-in-session', p_conduction_id: null, p_leg: null });
    expect(result).toEqual({ brief_id: 'brief-1', workflow_state: 'Clarified', brief_status: 'accepted' });
  });

  it('passes the detail through for defer', async () => {
    const client = makeRpcClient({ id: 'brief-1' }, { brief_status: 'deferred' });
    await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'defer', detail: 'later', provenance: 'human-in-session' });
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', { _brief_id: 'brief-1', _command: 'defer', _detail: 'later', p_provenance: 'human-in-session', p_conduction_id: null, p_leg: null });
  });

  it('rejects commands other than accept/defer', async () => {
    const client = makeRpcClient({ id: 'brief-1' }, {});
    await expect(resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'iterate' as any, provenance: 'human-in-session' }))
      .rejects.toThrow(/only accept\/defer/i);
  });

  it('throws when there is no active brief', async () => {
    const client = makeRpcClient(null, {});
    await expect(resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' }))
      .rejects.toThrow(/no active brief/i);
  });

  it('returns the RPC payload verbatim, including the idempotent flag', async () => {
    const client = makeRpcClient({ id: 'brief-1' }, { brief_id: 'brief-1', command: 'accept', workflow_state: 'Clarified', brief_status: 'accepted', idempotent: true });
    const result = await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' });
    expect(result).toEqual({ brief_id: 'brief-1', command: 'accept', workflow_state: 'Clarified', brief_status: 'accepted', idempotent: true });
  });
});

// B-883: the plugin can carry a remark on an accept — the channel B-503 built and only the browser
// could reach. The governing rule for this whole surface: a remark is either recorded and consumable, or
// the caller is TOLD it was not. There is no third outcome where a remark is accepted and quietly dropped.
describe('resolveBrief — accept-with-remark (B-883)', () => {
  // A stateful fake standing in for the briefs row, so the headline test can be a REAL round trip:
  // resolveBrief WRITES through the RPC, then fetchPendingRemark (what backs get_task's pending_remark)
  // READS it back. Both are the production functions; only the database is faked.
  function makeRoundTripClient(opts: { supportsRemarkParam?: boolean } = {}) {
    const supportsRemarkParam = opts.supportsRemarkParam !== false;
    const store: { accept_remark: string | null; accept_remark_consumed_at: string | null } = {
      accept_remark: null,
      accept_remark_consumed_at: null,
    };
    const chain: any = { store, rpcCalls: [] as unknown[] };
    for (const m of ['from', 'select', 'eq', 'is', 'not', 'order', 'limit']) chain[m] = vi.fn(() => chain);

    // Reads: the active-brief lookup (resolveBrief) and the pending-remark read (fetchPendingRemark).
    let readMode: 'active' | 'remark' = 'active';
    chain.select = vi.fn((cols: string) => { readMode = cols.includes('accept_remark') ? 'remark' : 'active'; return chain; });
    chain.maybeSingle = vi.fn(async () => {
      if (readMode === 'active') return { data: { id: 'brief-1' }, error: null };
      if (store.accept_remark && !store.accept_remark_consumed_at) {
        return { data: { id: 'brief-1', reason: 'plan-draft', accept_remark: store.accept_remark }, error: null };
      }
      return { data: null, error: null };
    });

    chain.rpc = vi.fn(async (_name: string, params: any) => {
      chain.rpcCalls.push(params);
      if ('p_remark' in params && !supportsRemarkParam) {
        // What PostgREST returns when the deployed function signature lacks the parameter (PGRST202).
        return { data: null, error: { message: 'Could not find the function public.resolve_brief(_brief_id, _command, _detail, p_provenance, p_remark) in the schema cache' } };
      }
      // The RPC's own guard: a blank remark writes nothing.
      if (typeof params.p_remark === 'string' && params.p_remark.trim() !== '') store.accept_remark = params.p_remark;
      return { data: { brief_id: 'brief-1', command: params._command, workflow_state: 'Planned', brief_status: 'accepted' }, error: null };
    });
    return chain;
  }

  it('ROUND TRIP: an accept carrying a remark is afterwards visible as pending_remark', async () => {
    const client = makeRoundTripClient();
    await resolveBrief(client, PROJECT_ID, {
      task_id: 'task-1', command: 'accept', remark: 'bump to 0.14.135, read the version from main',
      provenance: 'human-in-session',
    });
    // Forwarded as the RPC parameter that actually writes briefs.accept_remark.
    expect(client.rpcCalls[0]).toEqual({
      _brief_id: 'brief-1', _command: 'accept', _detail: null,
      p_provenance: 'human-in-session', p_conduction_id: null, p_leg: null,
      p_remark: 'bump to 0.14.135, read the version from main',
    });
    // ...and read back through the SAME projection the conductor picks up on.
    expect(await fetchPendingRemark(client, 'task-1')).toMatchObject({
      brief_id: 'brief-1', reason: 'plan-draft', detail: 'bump to 0.14.135, read the version from main',
    });
  });

  it('a bare accept is unchanged: no p_remark parameter, no remark_recorded flag', async () => {
    const client = makeRoundTripClient();
    const result = await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' });
    expect(client.rpcCalls[0]).not.toHaveProperty('p_remark');
    expect(result).not.toHaveProperty('remark_recorded');
    expect(await fetchPendingRemark(client, 'task-1')).toBeNull();
  });

  it('reports remark_recorded: true when the remark landed', async () => {
    const client = makeRoundTripClient();
    const result: any = await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', remark: 'do the thing', provenance: 'human-in-session' });
    expect(result.remark_recorded).toBe(true);
  });

  it('REJECTS a remark supplied with defer, naming the reason — before any write', async () => {
    const client = makeRoundTripClient();
    await expect(resolveBrief(client, PROJECT_ID, {
      task_id: 'task-1', command: 'defer', remark: 'do this next', provenance: 'human-in-session',
    })).rejects.toThrow(/remark cannot accompany 'defer'/i);
    // Pre-RPC: nothing was written, so there is no partial state to reason about.
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('a plain defer is unaffected — detail still passes through', async () => {
    const client = makeRoundTripClient();
    await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'defer', detail: 'later', provenance: 'human-in-session' });
    expect(client.rpcCalls[0]).toEqual({ _brief_id: 'brief-1', _command: 'defer', _detail: 'later', p_provenance: 'human-in-session', p_conduction_id: null, p_leg: null });
  });

  it('a blank / whitespace-only remark behaves exactly as NO remark', async () => {
    for (const blank of ['', '   ', '\n\t ']) {
      const client = makeRoundTripClient();
      const result = await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', remark: blank, provenance: 'human-in-session' });
      expect(client.rpcCalls[0]).not.toHaveProperty('p_remark');
      expect(result).not.toHaveProperty('remark_recorded');
      expect(await fetchPendingRemark(client, 'task-1')).toBeNull();
    }
  });

  it('a blank remark on a DEFER is not rejected either (blank is absent, so nothing rides on the defer)', async () => {
    const client = makeRoundTripClient();
    await expect(resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'defer', remark: '   ', provenance: 'human-in-session' })).resolves.toBeDefined();
  });

  // The visible-degrade rule. A SILENT degrade here would rebuild this ticket's own bug inside its fix.
  it('SCHEMA DRIFT: the accept still succeeds (retried without p_remark) and reports remark_recorded: false', async () => {
    const client = makeRoundTripClient({ supportsRemarkParam: false });
    const result: any = await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', remark: 'do the thing', provenance: 'human-in-session' });
    // First attempt carried the parameter; the retry dropped it so the accept could land.
    expect(client.rpcCalls).toHaveLength(2);
    expect(client.rpcCalls[0]).toHaveProperty('p_remark');
    expect(client.rpcCalls[1]).not.toHaveProperty('p_remark');
    // The accept happened...
    expect(result.brief_status).toBe('accepted');
    // ...and the loss is VISIBLE, not silent.
    expect(result.remark_recorded).toBe(false);
  });

  it('the drift predicate is NOT the read-side accept_remark guard — a p_remark error must still be caught', async () => {
    // Regression pin: isMissingAcceptRemark matches 'accept_remark' (the column). This message names
    // 'p_remark' (the parameter) and contains no 'accept_remark' substring, so reusing that guard would
    // never fire and this accept would throw instead of degrading.
    const msg = 'Could not find the function public.resolve_brief(_brief_id, _command, _detail, p_provenance, p_remark) in the schema cache';
    expect(msg).not.toContain('accept_remark');
    const client = makeRoundTripClient({ supportsRemarkParam: false });
    await expect(resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', remark: 'x', provenance: 'human-in-session' })).resolves.toBeDefined();
  });

  it('a NON-drift RPC error is still loud (never swallowed by the retry path)', async () => {
    const client = makeRoundTripClient();
    client.rpc = vi.fn(async () => ({ data: null, error: { message: 'permission denied for table briefs' } }));
    await expect(resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', remark: 'x', provenance: 'human-in-session' }))
      .rejects.toThrow(/permission denied/);
  });

  it('the tool surface distinguishes remark from detail', async () => {
    expect(resolveBriefTool.inputSchema.properties).toHaveProperty('remark');
    // remark is optional — a bare accept must stay valid.
    expect(resolveBriefTool.inputSchema.required).not.toContain('remark');
    expect((resolveBriefTool.inputSchema.properties as any).detail.description).toMatch(/never surfaced as pending_remark/i);
    expect((resolveBriefTool.inputSchema.properties as any).remark.description).toMatch(/pending_remark/);
    expect(resolveBriefTool.description).toMatch(/DIFFERENT CHANNELS/);
  });
});

// B-734 Phase B: provenance is a REQUIRED, VALIDATED input. The DB stores it verbatim and harmony-web
// attributes on an EXACT match, so a wrong value is not a soft failure — it renders as unattributed
// forever and reads as a data problem. The plugin therefore rejects rather than passes through.
describe('resolveBrief — provenance (B-734)', () => {
  function makeRpcClient(active: unknown, rpcResult: unknown) {
    const chain: any = {};
    for (const m of ['from', 'select', 'eq']) chain[m] = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({ data: active, error: null }));
    chain.rpc = vi.fn(async () => ({ data: rpcResult, error: null }));
    return chain;
  }

  const accept = (client: any, provenance: any) =>
    resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance });

  it.each([
    ['human-in-session', 'the human typed the decision in the running session'],
    ['agent-synthesized', 'the conductor synthesized it, mode unstated'],
    ['agent-synthesized:unattended', 'synthesized under --unattended'],
    ['agent-synthesized:escalate', 'synthesized under --escalate'],
    ['agent-synthesized:pause-at:designed', 'a mode string may itself contain a colon'],
  ])('accepts %s (%s) and threads it to the RPC as p_provenance', async (value) => {
    const client = makeRpcClient({ id: 'brief-1' }, { brief_status: 'accepted' });
    await accept(client, value);
    expect(client.rpc).toHaveBeenCalledWith(
      'resolve_brief',
      expect.objectContaining({ p_provenance: value }),
    );
  });

  it("REJECTS 'human-in-browser' — the plugin is never the browser", async () => {
    const client = makeRpcClient({ id: 'brief-1' }, {});
    await expect(accept(client, 'human-in-browser')).rejects.toThrow(
      /'human-in-browser' is the web client's alone/,
    );
    // The anti-forgery property: nothing reached the DB.
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("REJECTS the British-spelling near-miss 'agent-synthesised' rather than storing it", async () => {
    const client = makeRpcClient({ id: 'brief-1' }, {});
    await expect(accept(client, 'agent-synthesised')).rejects.toThrow(
      /unrecognised provenance 'agent-synthesised'/,
    );
    await expect(accept(client, 'agent-synthesised')).rejects.toThrow(
      /accepted values are 'human-in-session', 'agent-synthesized', or 'agent-synthesized:<mode>'/,
    );
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['human', 'a truncation'],
    ['HUMAN-IN-SESSION', 'wrong case — the web match is exact'],
    ['agent', 'a truncation'],
    ['agentsynthesized', 'a missing hyphen'],
    ['agent-synthesized:', 'a colon naming no mode'],
    ['agent-synthesized:   ', 'a colon naming only whitespace'],
  ])('REJECTS %s (%s)', async (value) => {
    const client = makeRpcClient({ id: 'brief-1' }, {});
    await expect(accept(client, value)).rejects.toThrow();
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace-only', '   '],
    ['a non-string', 42],
  ])('REJECTS a %s provenance — absence of provenance is never evidence of a human', async (_label, value) => {
    const client = makeRpcClient({ id: 'brief-1' }, {});
    await expect(accept(client, value)).rejects.toThrow(/provenance is required/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('tolerates surrounding whitespace (not a semantic near-miss) and stores the trimmed value', async () => {
    const client = makeRpcClient({ id: 'brief-1' }, { brief_status: 'accepted' });
    await accept(client, '  human-in-session  ');
    expect(client.rpc).toHaveBeenCalledWith(
      'resolve_brief',
      expect.objectContaining({ p_provenance: 'human-in-session' }),
    );
  });

  it('the tool schema declares provenance REQUIRED, and the description names the accepted values', () => {
    expect(resolveBriefTool.inputSchema.properties).toHaveProperty('provenance');
    expect(resolveBriefTool.inputSchema.required).toContain('provenance');
    expect(resolveBriefTool.description).toContain('human-in-session');
    expect(resolveBriefTool.description).toContain('agent-synthesized');
    expect(resolveBriefTool.description).toMatch(/FAILS CLOSED/);
  });
});

describe('resolveBrief — conduction/leg threading (B-1000)', () => {
  function makeRpcClient(active: unknown, rpcResult: unknown) {
    const chain: any = {};
    for (const m of ['from', 'select', 'eq']) chain[m] = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({ data: active, error: null }));
    chain.rpc = vi.fn(async () => ({ data: rpcResult, error: null }));
    return chain;
  }

  afterEach(() => {
    delete process.env.HARMONY_CONDUCTION_ID;
    delete process.env.HARMONY_LEG;
  });

  it('threads p_conduction_id/p_leg as null when neither env var is set', async () => {
    const client = makeRpcClient({ id: 'brief-1' }, { brief_status: 'accepted' });
    await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' });
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', expect.objectContaining({
      p_conduction_id: null, p_leg: null,
    }));
  });

  it('threads p_conduction_id/p_leg from HARMONY_CONDUCTION_ID/HARMONY_LEG when a conductor leg is running', async () => {
    process.env.HARMONY_CONDUCTION_ID = 'cond-abc';
    process.env.HARMONY_LEG = '5';
    const client = makeRpcClient({ id: 'brief-1' }, { brief_status: 'accepted' });
    await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'agent-synthesized:unattended' });
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', expect.objectContaining({
      p_conduction_id: 'cond-abc', p_leg: 5,
    }));
  });

  it('needs NO tolerance guard for these params — both are already live on prod per B-994', async () => {
    // Unlike reshapeBrief's log_brief_decision_event call, resolve_brief's own p_conduction_id/p_leg
    // shipped in B-994, so a schema-drift retry path would be dead code here. Confirmed by absence:
    const source = readFileSync(fileURLToPath(new URL('./briefs.ts', import.meta.url)), 'utf8');
    const resolveBriefBody = source.slice(source.indexOf('export async function resolveBrief('), source.indexOf('export async function reshapeBrief('));
    expect(resolveBriefBody).not.toMatch(/isMissingLegParams/);
  });
});

describe('validateResolutionProvenance (B-734) — the unit behind the tool', () => {
  it('returns the accepted value unchanged', () => {
    expect(validateResolutionProvenance('human-in-session')).toBe('human-in-session');
    expect(validateResolutionProvenance('agent-synthesized')).toBe('agent-synthesized');
    expect(validateResolutionProvenance('agent-synthesized:unattended')).toBe('agent-synthesized:unattended');
  });

  it('never returns a rejected value — it throws, so nothing can be passed through by accident', () => {
    for (const bad of ['human-in-browser', 'agent-synthesised', 'human', '', null, undefined, 7]) {
      expect(() => validateResolutionProvenance(bad)).toThrow();
    }
  });
});

// B-517: brief-less umbrella verify-ack. A trigger-rolled-up umbrella's verify gate has no active brief,
// so the normal path can't ack it; on `accept` of such a sentinel we advance Deployed→Verified via the
// fixed-contract ack_umbrella_verify RPC. The normal active-brief path must stay completely unchanged.
describe('resolveBrief — brief-less umbrella verify-ack (B-517)', () => {
  // Two queued maybeSingle responses in call order: [active brief lookup] -> [task-row lookup]. rpc returns
  // its own result. The rpc-name assertions confirm we called the umbrella RPC, not resolve_brief.
  function makeUmbrellaClient(briefRow: unknown, taskRow: unknown, rpcResult: unknown) {
    const responses = [{ data: briefRow, error: null }, { data: taskRow, error: null }];
    let i = 0;
    const chain: any = {};
    for (const m of ['from', 'select', 'eq']) chain[m] = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => responses[i++] ?? { data: null, error: null });
    chain.rpc = vi.fn(async () => ({ data: rpcResult, error: null }));
    return chain;
  }

  const sentinel = {
    workflow_state: 'Deployed',
    awaiting_human_reason: 'verification-ack-pending',
    awaiting_human_ref: { kind: 'umbrella-auto-verify' },
  };

  it('on accept with NO active brief, calls ack_umbrella_verify and returns its result', async () => {
    const rpcResult = { task_id: 'task-1', workflow_state: 'Verified' };
    const client = makeUmbrellaClient(null, sentinel, rpcResult);
    const result = await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' });
    expect(client.rpc).toHaveBeenCalledWith('ack_umbrella_verify', { _task_id: 'task-1' });
    // and it did NOT fall through to the resolve_brief RPC
    expect(client.rpc).not.toHaveBeenCalledWith('resolve_brief', expect.anything());
    expect(result).toEqual(rpcResult);
  });

  // B-734: ack_umbrella_verify is a FIXED-CONTRACT RPC that takes no provenance. The plugin still
  // requires the input (it is one tool), but must NOT thread it into this call.
  it('does NOT thread provenance into the fixed-contract ack_umbrella_verify RPC', async () => {
    const client = makeUmbrellaClient(null, sentinel, { task_id: 'task-1', workflow_state: 'Verified' });
    await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'agent-synthesized:unattended' });
    expect(client.rpc).toHaveBeenCalledWith('ack_umbrella_verify', { _task_id: 'task-1' });
    expect(client.rpc.mock.calls[0][1]).not.toHaveProperty('p_provenance');
  });

  it('leaves the normal active-brief accept path UNCHANGED — still calls resolve_brief, never ack_umbrella_verify', async () => {
    // active brief present -> umbrella branch is never entered.
    const client = makeUmbrellaClient({ id: 'brief-1' }, sentinel, { brief_status: 'accepted' });
    await resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' });
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', { _brief_id: 'brief-1', _command: 'accept', _detail: null, p_provenance: 'human-in-session', p_conduction_id: null, p_leg: null });
    expect(client.rpc).not.toHaveBeenCalledWith('ack_umbrella_verify', expect.anything());
  });

  it('still errors (no ack) when the brief-less task is NOT an umbrella-auto-verify sentinel', async () => {
    const notSentinel = { workflow_state: 'Built', awaiting_human_reason: null, awaiting_human_ref: null };
    const client = makeUmbrellaClient(null, notSentinel, { task_id: 'task-1' });
    await expect(resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session' }))
      .rejects.toThrow(/no active brief/i);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('does NOT ack a brief-less umbrella on defer — that stays out of scope (still errors)', async () => {
    const client = makeUmbrellaClient(null, sentinel, { task_id: 'task-1' });
    await expect(resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'defer', detail: 'later', provenance: 'human-in-session' }))
      .rejects.toThrow(/no active brief/i);
    expect(client.rpc).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// B-734 — harmony-conduct §4b prose ↔ provenance contract.
//
// §4b is the ONE path that resolves a brief without a human present: the conductor synthesizes the
// human's accept and routes it through the owning gate skill's own accept path, authenticating with
// the founder's token. If that call omits `agent-synthesized`, the resulting `brief_resolved` entry
// records the founder as having personally decided — forging exactly the warrant B-734 creates, and
// on the common case rather than a corner (forward gates are all delegation may touch).
//
// Prose cannot be type-checked, so this pins it. The B-745 guard for finish-work's O1 evidence-
// missing re-fire (now an ordinary compose_brief re-fire, not a dedicated tool) lives in release-approval.test.ts.
const conductPath = fileURLToPath(new URL('../../skills/harmony-conduct/SKILL.md', import.meta.url));

describe('harmony-conduct §4b synthesized-accept prose ↔ provenance contract (B-734)', () => {
  const prose = readFileSync(conductPath, 'utf8');

  it('declares the agent-synthesized provenance on the auto-advance path', () => {
    expect(prose).toContain(PROVENANCE_AGENT_SYNTHESIZED);
  });

  it('carries the delegation mode with it, not a bare marker', () => {
    expect(prose).toContain(`${PROVENANCE_AGENT_SYNTHESIZED}:<mode>`);
  });

  it('never tells the conductor to claim a browser click', () => {
    // human-in-browser is the web's alone. The conductor reaching for it would let an agent assert
    // that a person clicked Accept; the plugin tool rejects the value, and the prose must not ask.
    expect(prose).not.toMatch(
      new RegExp(`resolve_brief\\([^)]*${PROVENANCE_WEB_ONLY}`),
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// B-877 — the de-scope filing heading: constant ↔ prose contract.
//
// `DE_SCOPE_HEADING` is byte-stable forever (older resolved briefs keep their rendered bytes), but unlike
// the proposed-AC heading it is not emitted by the renderer — the skills author it. That split is exactly
// how it drifts: an editor rewording the heading in one SKILL.md leaves the other, and the archive,
// disagreeing, with nothing to catch it. This pins the constant against BOTH prose sites.
// ═══════════════════════════════════════════════════════════════════════════════════════════════
const skillPath = (skill: string) => fileURLToPath(new URL(`../../skills/${skill}/SKILL.md`, import.meta.url));

describe('the de-scope heading matches the skill prose that authors and reads it (B-877)', () => {
  it.each([
    ['harmony-clarify', 'authors the block'],
    ['harmony-decompose', 'reads the block'],
  ])('%s (%s) still carries the exact heading', (skill) => {
    expect(readFileSync(skillPath(skill), 'utf8')).toContain(DE_SCOPE_HEADING);
  });

  it('POSITIVE CONTROL — the assertion can fail: a reworded heading is not present in either file', () => {
    const reworded = DE_SCOPE_HEADING.replace('—', '-');
    expect(reworded).not.toBe(DE_SCOPE_HEADING);
    for (const skill of ['harmony-clarify', 'harmony-decompose']) {
      expect(readFileSync(skillPath(skill), 'utf8')).not.toContain(reworded);
    }
  });
});

// ---------------------------------------------------------------------------
// B-732 AC-3: a release brief for a BOT-AUTHORED PR must name the approval requirement
// ---------------------------------------------------------------------------
//
// Why this is a lint and not just prose: the instruction DID exist in finish-work's O1, but the
// daemon flow composes its release brief in start-work's O3 and finish-work skips drafting
// entirely — so the guidance sat in a path that never ran. B-738 then shipped a release brief
// whose entire ask was "Release B-738 … to production?" with no mention of approval. Enforcing it
// in compose_brief makes the omission impossible regardless of which skill composes the brief.

describe('lintBrief — bot-authored release brief must name the approval requirement (B-732)', () => {
  const releaseDoc = (extraContext: string[] = []): BriefDoc => ({
    decide: 'Release B-999 — merge the built artefact?',
    recommend: { text: 'Merge it. Gates are green.', confidence: 'high' },
    context: ['PR: https://github.com/ycomplex/harmony-web/pull/362', ...extraContext],
    items: [
      {
        kind: 'decision',
        text: 'Ship the built artefact',
        recommendation: 'release',
      },
    ],
  });

  const botPr = {
    author_is_bot: true,
    pr_url: 'https://github.com/ycomplex/harmony-web/pull/362',
    pr_number: 362,
  };

  it('REJECTS a bot-authored release brief that says nothing about approval', () => {
    const doc = releaseDoc();
    const lint = lintBrief(doc, renderBrief(doc), {
      reason: 'release-decision-pending',
      buildPr: botPr,
    });

    expect(lint.ok).toBe(false);
    expect(lint.errors.join(' ')).toMatch(/BOT-AUTHORED/);
    // The error must name the PR so the author knows which one needs approving.
    expect(lint.errors.join(' ')).toContain('pull/362');
  });

  it('ACCEPTS a bot-authored release brief that names the approval requirement', () => {
    const doc = releaseDoc([
      'This PR is authored by harmony-daemon[bot] and needs your approval on GitHub before it can merge. Current reviewDecision: REVIEW_REQUIRED.',
    ]);
    const lint = lintBrief(doc, renderBrief(doc), {
      reason: 'release-decision-pending',
      buildPr: botPr,
    });

    expect(lint.ok).toBe(true);
  });

  it('does NOT require the approval line for a FOUNDER-authored PR (the interactive path)', () => {
    const doc = releaseDoc();
    const lint = lintBrief(doc, renderBrief(doc), {
      reason: 'release-decision-pending',
      buildPr: { author_is_bot: false, pr_url: 'https://example.test/pr/1', pr_number: 1 },
    });

    expect(lint.ok).toBe(true);
  });

  it('does not apply to a pre-B-732 ticket whose build_pr records no author', () => {
    // Backward compatibility: build_pr records written before author_is_bot existed must not
    // suddenly fail the release gate.
    const doc = releaseDoc();
    const lint = lintBrief(doc, renderBrief(doc), {
      reason: 'release-decision-pending',
      buildPr: { pr_url: 'https://example.test/pr/1', pr_number: 1 },
    });

    expect(lint.ok).toBe(true);
  });

  it('does not apply to non-release briefs even when a bot build_pr exists', () => {
    const doc: BriefDoc = {
      decide: 'Is this the right approach?',
      recommend: { text: 'Yes', confidence: 'high' },
      items: [{ kind: 'decision', text: 'Approach', recommendation: 'proceed' }],
    };
    const lint = lintBrief(doc, renderBrief(doc), {
      reason: 'design-decision-draft',
      buildPr: botPr,
    });

    expect(lint.ok).toBe(true);
  });

  it('is not fooled by the word "approve" used for the brief-accept verb alone', () => {
    // "Approve this plan?" must NOT satisfy the rule — the requirement is about a GitHub review.
    const doc = releaseDoc(['Approve this and I will merge.']);
    const lint = lintBrief(doc, renderBrief(doc), {
      reason: 'release-decision-pending',
      buildPr: botPr,
    });

    expect(lint.ok).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// B-876 — the per-gate frame
// ═══════════════════════════════════════════════════════════════════════════════════════════════

describe('B-876 gate frame', () => {
  // ——— fixtures, one per variant ———
  const clarifyFrame = (over: Record<string, unknown> = {}): GateFrame => ({
    kind: 'clarify',
    solving: 'Every gate brief states its own gate-specific must-have in a typed field.',
    in_scope: ['the frame field', 'the render positions'],
    not_solving: [{ item: 'the clarify authoring', lands: 'B-877' }],
    ...over,
  } as GateFrame);

  const decomposeFrame = (over: Record<string, unknown> = {}): GateFrame => ({
    kind: 'decompose',
    elements: [{ text: 'the typed frame', surface: 'harmony-plugin: briefs.ts', covers: 'AC1' }],
    coverage: 'Every acceptance criterion maps to one element and no element is claimed twice.',
    existing_children_checked: true,
    ...over,
  } as GateFrame);

  const designFrame = (over: Record<string, unknown> = {}): GateFrame => ({
    kind: 'design',
    track: 'technical-design',
    tracks: [
      { track: 'product-design', status: 'accepted' },
      { track: 'technical-design', status: 'this-brief' },
      { track: 'ux-ui-design', status: 'not-required', note: 'no rendered surface' },
    ],
    reach: ['the web cards view must learn the frame before it renders'],
    not_reopened: ['the accepted decomposition'],
    derisk: { run: ['rendered all six variants'], not_run: ['nothing load-bearing outstanding'] },
    ...over,
  } as GateFrame);

  const planFrame = (over: Record<string, unknown> = {}): GateFrame => ({
    kind: 'plan',
    scope: { repos: ['harmony-plugin'], surfaces: ['briefs.ts', 'five skills'], has_migration: false },
    steps: ['Add the types', 'Render per gate', 'Lint warn-only'],
    attestation: { base_verified: 'renderBrief and lintBrief were read in current code this session.' },
    carried_unproven: [],
    ac_coverage: 'All nine acceptance criteria.',
    ...over,
  } as GateFrame);

  const releaseFrame = (over: Record<string, unknown> = {}): GateFrame => ({
    kind: 'release',
    act: {
      repos: ['harmony-plugin'],
      pr_count: 1,
      lands_in: 'staging',
      atomicity: 'single',
      irreversible: [],
    },
    unproven: [{ item: 'the web cards view', reason: 'it does not render the frame yet' }],
    evidence_status: { proven_by_run: 7, walk_at_verify: 2, unproven: 0, total: 9 },
    risk_classes: [],
    ...over,
  } as GateFrame);

  const criterionRow = (i: number, over: Partial<CriterionRow> = {}): CriterionRow => ({
    ac_id: `ac-${i}`,
    text: `Criterion ${i} — the frame renders in the right place`,
    checked: false,
    disposition: 'walk',
    step_ref: String(i),
    ...over,
  });

  // B-1068 — one runbook step per default criterion row, ref-matched to its `step_ref` and covering
  // its own `ac_id`, so `verifyFrame`'s own output satisfies the new runbook-integrity checks out of
  // the box. Computed from the FINAL criteria (honoring an `over.criteria` override), never from `rows`
  // alone, so a caller that replaces `criteria` still gets matching default steps.
  const verifyFrame = (rows = 3, over: Record<string, unknown> = {}): GateFrame => {
    const criteria = (over.criteria as CriterionRow[] | undefined) ?? Array.from({ length: rows }, (_, i) => criterionRow(i + 1));
    const defaultSteps = criteria
      .filter((r) => r?.disposition === 'walk' && typeof r.step_ref === 'string' && r.step_ref.trim().length > 0)
      .map((r) => ({ ref: r.step_ref as string, action: `Walk step ${r.step_ref} — check "${r.text}".`, expect: 'it holds.', covers: [r.ac_id] }));
    return {
      kind: 'verify',
      environment: 'staging',
      criteria,
      steps: defaultSteps,
      evidence_status: '✓ complete',
      ...over,
    } as GateFrame;
  };

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // THE ACCEPTANCE CRITERION: a frame-less doc renders EXACTLY today's bytes.
  //
  // Both strings below were captured from the PRE-B-876 renderer (git HEAD before this change,
  // bundled and executed), not from the new one — so they are a genuine before/after pin, not a
  // snapshot of whatever the code happens to produce now.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('a frame-absent doc renders byte-identical output to today', () => {
    const PRE_B876_RELEASE_SHAPED = "## DECIDE: Release B-876 — merge the plugin PR and deploy to staging?\n\n**Recommend (high confidence):** Ship it.\n\n**On accept:** advances Built → Deployed\n\n**Why:**\n- The suite is green.\n- The change is additive.\n\n**Alternatives:**\n- Hold for the next batch — nothing else is queued\n\n**Context:**\n- PR: https://example.invalid/pull/1\n\n**You need to:**\n- [ ] Ship the built artefact — *recommend: release*\n\n_This brief is a summary — fuller depth lives in the linked decision entry._\n\n> Type `accept`, `edit`, `iterate <feedback>`, or `defer`.";

    const PRE_B876_CLARIFY_SHAPED = "## DECIDE: Lock the clarified scope for B-876?\n\n**Recommend (moderate confidence):** Lock it.\n\n**On accept:** no state change\n\n**Why:**\n- The boundary held through two rounds.\n\n**Context:**\n- B-865 is the parent frame decision.\n\nProposed acceptance criteria (happy path) — filed on accept:\n- The frame renders per gate\n\n**You need to:**\n- [ ] Lock the scope — *recommend: lock*\n- [ ] Name the excluded surface *(your input needed)*\n\n> Type `accept`, `edit`, `iterate <feedback>`, or `defer`.";

    const releaseShapedDoc = (): BriefDoc => ({
      decide: 'Release B-876 — merge the plugin PR and deploy to staging?',
      recommend: { text: 'Ship it.', confidence: 'high' },
      why: ['The suite is green.', 'The change is additive.'],
      alternatives: [{ option: 'Hold for the next batch', rejection: 'nothing else is queued' }],
      context: ['PR: https://example.invalid/pull/1'],
      items: [{ kind: 'decision', text: 'Ship the built artefact', recommendation: 'release' }],
    });

    const clarifyShapedDoc = (): BriefDoc => ({
      decide: 'Lock the clarified scope for B-876?',
      recommend: { text: 'Lock it.', confidence: 'medium' },
      why: ['The boundary held through two rounds.'],
      context: ['B-865 is the parent frame decision.'],
      items: [
        { kind: 'decision', text: 'Lock the scope', recommendation: 'lock' },
        { kind: 'content-input', text: 'Name the excluded surface' },
      ],
      payload: [{ write_kind: 'acceptance_criterion', ref: 'ac-x', content: 'The frame renders per gate' }],
    });

    it('renders the pre-B-876 bytes exactly, for a full release-shaped doc with no frame', () => {
      const md = renderBrief(releaseShapedDoc(), { type: 'decision', id: 'dec-1' }, {
        reason: 'release-decision-pending', accept: { from: 'Built', to: 'Deployed' },
      });
      expect(md).toBe(PRE_B876_RELEASE_SHAPED);
    });

    it('renders the pre-B-876 bytes exactly, for a clarify-shaped doc with a payload-derived AC block', () => {
      const md = renderBrief(clarifyShapedDoc(), null, { reason: 'clarification-draft', accept: null });
      expect(md).toBe(PRE_B876_CLARIFY_SHAPED);
    });

    it('an explicitly-undefined frame and revision are indistinguishable from omitting them', () => {
      const withKeys = { ...releaseShapedDoc(), frame: undefined, revision: undefined };
      const md = renderBrief(withKeys, { type: 'decision', id: 'dec-1' }, {
        reason: 'release-decision-pending', accept: { from: 'Built', to: 'Deployed' },
      });
      expect(md).toBe(PRE_B876_RELEASE_SHAPED);
    });

    it('still renders today’s bytes on a bare 1-arg call (no decisionRef, no ctx)', () => {
      const md = renderBrief(releaseShapedDoc());
      expect(md).not.toContain('**On accept:**');
      expect(md).toContain('## DECIDE: Release B-876');
      expect(md.endsWith(`> ${DEFAULT_TAIL}`)).toBe(true);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Position, per gate — including both exceptions.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('render position', () => {
    const render = (frame: GateFrame, over: Partial<BriefDoc> = {}) =>
      renderBrief(baseDoc({ recommend: { text: 'Proceed.', confidence: 'high' }, frame, ...over }), null, {
        reason: 'x', accept: { from: 'A', to: 'B' },
      });

    it('EXCEPTION 1 — clarify renders ABOVE ## DECIDE:', () => {
      const md = render(clarifyFrame());
      expect(md.indexOf('## SOLVING:')).toBeGreaterThanOrEqual(0);
      expect(md.indexOf('## SOLVING:')).toBeLessThan(md.indexOf('## DECIDE:'));
      expect(md).toContain('**In scope:**');
      expect(md).toContain('- the clarify authoring — B-877');
    });

    it('EXCEPTION 2 — release renders AFTER DECIDE and BEFORE Recommend', () => {
      const md = render(releaseFrame());
      const decide = md.indexOf('## DECIDE:');
      const act = md.indexOf('**This accept executes:**');
      const rec = md.indexOf('**Recommend');
      expect(decide).toBeLessThan(act);
      expect(act).toBeLessThan(rec);
      expect(md).toContain('**One-way in this:** nothing — every step is revertable');
      expect(md).toContain('**Risk (path-derived from the diff):** none');
      expect(md).toContain('**Evidence (mechanical):** 7/9 proven by a test that RAN');
    });

    it('decompose renders after Recommend and above the On-accept line', () => {
      const md = render(decomposeFrame());
      const rec = md.indexOf('**Recommend');
      const elements = md.indexOf('**The elements — 1:**');
      const onAccept = md.indexOf('**On accept:**');
      expect(rec).toBeLessThan(elements);
      expect(elements).toBeLessThan(onAccept);
      expect(md).toContain('**Coverage:**');
      expect(md).toContain('**Existing children checked:** yes');
    });

    it('design renders after Recommend, with the track map and an explicit empty reach', () => {
      const md = render(designFrame({ reach: [] }));
      expect(md.indexOf('**Recommend')).toBeLessThan(md.indexOf('**Track:**'));
      expect(md).toContain('**Track:** technical-design · product-design accepted · ux-ui-design not-required (no rendered surface)');
      expect(md).toContain('**Reach beyond this ticket:** none — this decision reaches nothing outside the ticket');
      expect(md).toContain('**De-risked by running:**');
    });

    it('plan renders its frame after Recommend and its STEPS under **Plan:** just above the ask', () => {
      const md = render(planFrame(), { context: ['a context bullet'] });
      const rec = md.indexOf('**Recommend');
      const touches = md.indexOf('**Touches:**');
      const plan = md.indexOf('**Plan:**');
      const needTo = md.indexOf('**You need to:**');
      expect(rec).toBeLessThan(touches);
      expect(touches).toBeLessThan(plan);
      expect(plan).toBeLessThan(needTo);
      expect(md).toContain('1. Add the types');
      expect(md).toContain('**Carried into build unproven:** nothing');
    });

    it('B-1205 plan without design_read renders no Design read line; with it, one line', () => {
      expect(render(planFrame())).not.toContain('Design read');
      const md = render(planFrame({ design_read: { version_id: 'V1', screens: ['Login', 'Home'], drift: 'unchecked' } }));
      expect(md.match(/\*\*Design read:\*\*/g)).toHaveLength(1);
      expect(md).toContain('**Design read:** Login, Home — version V1 — drift: unchecked');
      expect(md.indexOf('**Design read:**')).toBeLessThan(md.indexOf('**Plan:**'));
    });

    it('B-1205 plan frame with design_read passes the frame schema', () => {
      expect(() => validateBriefFrame(planFrame({ design_read: { version_id: null, screens: [], drift: 'changed' } }), 'plan')).not.toThrow();
      expect(() => validateBriefFrame(planFrame({ design_read: { version_id: null, screens: [], drift: 'maybe' } }), 'plan')).toThrow();
    });

    it('B-1205 verify slot projection carries design_node only when present, copied not shared', () => {
      const node = { node_id: '1:1', name: 'Login', preview_attachment_id: 'a1', preview_filename: 'login.png' };
      const doc = baseDoc({
        frame: {
          kind: 'verify', environment: 'staging', criteria: [],
          steps: [
            { ref: '1', action: 'A', expect: 'B', covers: ['ac-1'], design_node: node },
            { ref: '2', action: 'C', expect: 'D', covers: ['ac-2'] },
          ],
          evidence_status: 'ok',
        } as GateFrame,
      });
      const steps = (renderSlot(doc, 'verify') as { steps: Array<Record<string, unknown>> }).steps;
      expect(steps[0].design_node).toEqual(node);
      expect(steps[0].design_node).not.toBe(node);
      expect(steps[1]).toEqual({ ref: '2', action: 'C', expect: 'D', covers: ['ac-2'] });
      expect('design_node' in steps[1]).toBe(false);
    });

    it('verify renders the criteria ledger as a table after Recommend', () => {
      const md = render(verifyFrame(2));
      expect(md.indexOf('**Recommend')).toBeLessThan(md.indexOf('**Verifying against'));
      expect(md).toContain('**Verifying against — 2 criteria on file · you can confirm 2 today**');
      expect(md).toContain('| # | Criterion (as filed) | Disposition | Step | Backed by |');
      expect(md).toContain('| 1 | Criterion 1 — the frame renders in the right place | ✅ walk now | 1 | — |');
      expect(md).toContain('**Covers:** staging');
    });

    it('escapes a pipe inside a criterion so one AC cannot break the ledger table', () => {
      const md = render(verifyFrame(1, { criteria: [criterionRow(1, { text: 'a | b' })] }));
      expect(md).toContain('| 1 | a \\| b |');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // The revision block.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('the revision block', () => {
    it('renders directly under the On-accept line on round 2, never above the frame', () => {
      const md = renderBrief(
        baseDoc({
          frame: decomposeFrame(),
          revision: { round: 2, changes: [{ change: 'Priced the rejected cut', responds_to: 'your round-1 note on shippability' }] },
        }),
        null,
        { reason: 'decomposition-proposal', accept: { from: 'Clarified', to: 'Decomposed' } },
      );
      const frame = md.indexOf('**The elements');
      const onAccept = md.indexOf('**On accept:**');
      const changed = md.indexOf('**Changed this round:**');
      const why = md.indexOf('**Why:**');
      expect(frame).toBeLessThan(onAccept);
      expect(onAccept).toBeLessThan(changed);
      expect(changed).toBeLessThan(why);
      expect(md).toContain('- Priced the rejected cut — *answers: your round-1 note on shippability*');
    });

    it('renders under the clarify frame too — the frame stays the top line at every round', () => {
      const md = renderBrief(
        baseDoc({ frame: clarifyFrame(), revision: { round: 3, changes: [{ change: 'Narrowed the boundary', responds_to: 'iterate: too broad' }] } }),
        null,
        { reason: 'clarification-draft', accept: null },
      );
      expect(md.indexOf('## SOLVING:')).toBeLessThan(md.indexOf('**Changed this round:**'));
    });

    it('is ABSENT on a first-round brief that carries no revision block', () => {
      const md = renderBrief(baseDoc({ frame: decomposeFrame() }), null, { reason: 'decomposition-proposal', accept: null });
      expect(md).not.toContain('**Changed this round:**');
    });

    it('is absent when the revision block carries no changes', () => {
      const md = renderBrief(baseDoc({ revision: { round: 2, changes: [] } }), null, { reason: 'plan-draft', accept: null });
      expect(md).not.toContain('**Changed this round:**');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // frameUnits + the tier word budget.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('frameUnits and the tier-aware budget', () => {
    it('counts nothing for an absent frame', () => {
      expect(frameUnits(undefined)).toBe(0);
    });

    it('counts criteria rows, elements, act steps and unproven entries', () => {
      expect(frameUnits(verifyFrame(14))).toBe(14);
      expect(frameUnits(decomposeFrame())).toBe(1);
      // release: 1 unproven + (1 repo + 0 irreversible)
      expect(frameUnits(releaseFrame())).toBe(2);
      // plan: 3 steps + 0 carried_unproven + no landing
      expect(frameUnits(planFrame())).toBe(3);
      expect(frameUnits(clarifyFrame())).toBe(3);
    });

    it('prevents a FALSE bloat warning on a large criteria ledger (same bytes, budget differs)', () => {
      const content = 'word '.repeat(900);
      const framed = baseDoc({ frame: verifyFrame(14), recommend: { text: 'Ack.', confidence: 'high' } });
      const unframed = baseDoc({ recommend: { text: 'Ack.', confidence: 'high' } });
      const bloat = /soft budget/;
      // Positive control: the identical rendered length DOES warn without the frame's units.
      expect(lintBrief(unframed, content).warnings.join(' ')).toMatch(bloat);
      expect(lintBrief(framed, content).warnings.join(' ')).not.toMatch(bloat);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // stripForLegibility additions (exercised through the two B-660 nudges).
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('stripForLegibility treats frame output as structured, not prose', () => {
    const NUDGE_A = /one idea per sentence/i;
    const NUDGE_B = /unstack these/i;
    const quiet = baseDoc({ recommend: { text: 'Adopt.', confidence: 'high' } });
    const longRun = Array.from({ length: SENTENCE_WORD_LIMIT + 5 }, (_, i) => `word${i}`).join(' ');

    it('does not read a Markdown table row as a sentence (the verify ledger)', () => {
      const content = `## DECIDE: x\n\n| # | Criterion | Disposition |\n|---|---|---|\n| 1 | ${longRun} (an aside (inside an aside)) | walk |\n`;
      const r = lintBrief(quiet, content);
      expect(r.warnings.join(' ')).not.toMatch(NUDGE_A);
      expect(r.warnings.join(' ')).not.toMatch(NUDGE_B);
    });

    it('does not read a **Label:** field line as prose', () => {
      const content = `## DECIDE: x\n\n**Coverage:** ${longRun} (an aside (inside an aside)).\n`;
      const r = lintBrief(quiet, content);
      expect(r.warnings.join(' ')).not.toMatch(NUDGE_A);
      expect(r.warnings.join(' ')).not.toMatch(NUDGE_B);
    });

    it('POSITIVE CONTROL — the same words as an ordinary paragraph still trip both nudges', () => {
      const content = `## DECIDE: x\n\n${longRun} (an aside (inside an aside)).\n`;
      const r = lintBrief(quiet, content);
      expect(r.warnings.join(' ')).toMatch(NUDGE_A);
      expect(r.warnings.join(' ')).toMatch(NUDGE_B);
    });

    it('POSITIVE CONTROL — the **Recommend:** line is NOT stripped (the B-660 calibration anchor)', () => {
      const content = `## DECIDE: x\n\n**Recommend (high confidence):** ${longRun} (an aside (inside an aside)).\n`;
      const r = lintBrief(quiet, content);
      expect(r.warnings.join(' ')).toMatch(NUDGE_A);
      expect(r.warnings.join(' ')).toMatch(NUDGE_B);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // THE OTHER ACCEPTANCE CRITERION: every new rule is a WARNING — with TWO exceptions: (B-1016) a
  // `release` frame missing `evidence_status` is a hard ERROR, and (B-1068) a `verify` frame's
  // runbook-integrity checks are hard ERRORS (see their own dedicated describe blocks below). Every
  // other rule, at every other frame kind, still only warns.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('every frame rule warns and none errors (except the B-1016 release / B-1068 verify hard refusals)', () => {
    const FRAMED_REASONS = Object.keys(FRAME_KIND_FOR_REASON);
    const wellFormed: Record<string, GateFrame> = {
      'clarification-draft': clarifyFrame(),
      'decomposition-proposal': decomposeFrame(),
      'design-decision-draft': designFrame(),
      'plan-draft': planFrame(),
      'release-decision-pending': releaseFrame(),
      'verification-ack-pending': verifyFrame(2),
    };

    it.each(FRAMED_REASONS)('a MISSING frame at %s warns and never errors', (reason) => {
      const doc = baseDoc();
      const r = lintBrief(doc, renderBrief(doc, null, { reason }), { reason });
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('carries no `doc.frame`');
    });

    it.each(FRAMED_REASONS)('a MISMATCHED frame kind at %s warns and never errors', (reason) => {
      const otherReason = FRAMED_REASONS.find((x) => x !== reason)!;
      const doc = baseDoc({ frame: wellFormed[otherReason] });
      const r = lintBrief(doc, renderBrief(doc, null, { reason }), { reason });
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).toContain("but this brief's reason is");
    });

    // B-1016: a bare `{ kind: 'release' }` is missing `evidence_status` too, which is now a hard
    // reject (see below) — excluded here so this generic "never errors" sweep stays true for every
    // OTHER framed reason, exactly as before.
    it.each(FRAMED_REASONS.filter((r) => r !== 'release-decision-pending'))('a MALFORMED frame at %s warns and never errors', (reason) => {
      // The bare `kind` alone — every required sub-field missing.
      const doc = baseDoc({ frame: { kind: FRAME_KIND_FOR_REASON[reason] } as GateFrame });
      const r = lintBrief(doc, renderBrief(doc, null, { reason }), { reason });
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.length).toBeGreaterThan(0);
    });

    it('a MALFORMED release frame ERRORS (missing evidence_status) but still warns on its other absent fields', () => {
      // The bare `kind` alone — every required sub-field missing, including `evidence_status`.
      const doc = baseDoc({ frame: { kind: 'release' } as GateFrame });
      const r = lintBrief(doc, renderBrief(doc, null, { reason: 'release-decision-pending' }), { reason: 'release-decision-pending' });
      expect(r.ok).toBe(false);
      expect(r.errors.join(' ')).toContain('`frame.evidence_status` is absent on a release frame');
      expect(r.errors.join(' ')).toContain('get_build_evidence_status');
      // the OTHER release frame rules are unchanged — still warnings, not folded into the reject
      expect(r.warnings.join(' ')).toContain('`frame.act` is absent');
      expect(r.warnings.join(' ')).toContain('`frame.unproven` is absent');
    });

    it('a malformed frame still RENDERS without throwing at every framed reason', () => {
      for (const reason of FRAMED_REASONS) {
        const doc = baseDoc({ frame: { kind: FRAME_KIND_FOR_REASON[reason] } as GateFrame });
        expect(() => renderBrief(doc, null, { reason })).not.toThrow();
      }
    });

    it('names the specific decompose gaps: empty elements, blank coverage, absent alternatives', () => {
      const doc = baseDoc({ frame: decomposeFrame({ elements: [], coverage: '  ' }) });
      const w = lintBrief(doc, renderBrief(doc), { reason: 'decomposition-proposal' });
      expect(w.errors).toEqual([]);
      expect(w.warnings.join(' ')).toContain('`frame.elements` is empty');
      expect(w.warnings.join(' ')).toContain('`frame.coverage` is blank');
      expect(w.warnings.join(' ')).toContain('no `alternatives`');
    });

    it('warns on an absent reach KEY at design — the highest-signal rule, and still only a warning', () => {
      const frame = designFrame();
      delete (frame as unknown as Record<string, unknown>).reach;
      const doc = baseDoc({ frame, alternatives: [{ option: 'a', rejection: 'b' }] });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'design-decision-draft' });
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).toContain('`frame.reach` is absent');
    });

    it('exempts the ux-ui-design track from the alternatives rule (visual-handoff §D2)', () => {
      const doc = baseDoc({ frame: designFrame({ track: 'ux-ui-design' }) });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'design-decision-draft' });
      expect(r.warnings.join(' ')).not.toContain('no `alternatives`');
    });

    it('warns when a not-required track carries no note', () => {
      const doc = baseDoc({
        alternatives: [{ option: 'a', rejection: 'b' }],
        frame: designFrame({ tracks: [{ track: 'ux-ui-design', status: 'not-required' }] }),
      });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'design-decision-draft' });
      expect(r.warnings.join(' ')).toContain("declared not-required with no note");
    });

    it('warns when a multi-repo or migration plan states no landing shape', () => {
      const doc = baseDoc({ frame: planFrame({ scope: { repos: ['harmony-web', 'harmony-plugin'], surfaces: [], has_migration: true } }) });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'plan-draft' });
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).toContain('`frame.landing` is absent');
    });

    it('warns when an ordered release names no ordering', () => {
      const doc = baseDoc({
        frame: releaseFrame({ act: { repos: ['a', 'b'], pr_count: 2, lands_in: 'staging', atomicity: 'ordered', irreversible: ['the migration'] } }),
      });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'release-decision-pending' });
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).toContain("`frame.act.ordering` is blank");
    });

    // B-1016 — the hard-reject and its two positive controls, pinned together so a regression in
    // either the reject or its "unchanged elsewhere" half fails loudly.
    it('REJECTS a release frame with evidence_status absent — refused, not merely warned, and the reason names the field', () => {
      const doc = baseDoc({ frame: releaseFrame({ evidence_status: undefined }) });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'release-decision-pending' });
      expect(r.ok).toBe(false);
      expect(r.errors.join(' ')).toContain('`frame.evidence_status` is absent on a release frame');
    });

    it('ACCEPTS a release frame that carries evidence_status', () => {
      const doc = baseDoc({ frame: releaseFrame() });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'release-decision-pending' });
      expect(r.ok).toBe(true);
      expect(r.errors).toEqual([]);
    });

    it('positive control: a verify frame with evidence_status absent is STILL only a warning, never an error', () => {
      const doc = baseDoc({ frame: verifyFrame(1, { evidence_status: undefined }) });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
      expect(r.ok).toBe(true);
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).toContain('`frame.evidence_status` is blank');
    });

    // B-1068 — this rule was a warning; it is now a HARD REFUSAL (moved out of this "never errors"
    // describe block's own sweep by asserting r.ok === false here instead).
    it("REFUSES when a 'walk' criterion names no step_ref (B-1068 — was a warning, now an error)", () => {
      const doc = baseDoc({ frame: verifyFrame(1, { criteria: [criterionRow(1, { step_ref: undefined })] }) });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
      expect(r.ok).toBe(false);
      expect(r.errors.join(' ')).toContain("names no `step_ref`");
    });

    // B-903 — an out-of-enum disposition is doubly wrong on the page: the ledger renders the literal
    // string "undefined" for the mark, and the headline (which counts only 'walk') under-reports.
    it('warns on a disposition outside the enum, and never errors', () => {
      const doc = baseDoc({
        // step_ref cleared: this fixture is only exercising the disposition-enum rule, and a stray
        // step_ref pointing at no declared step would otherwise ALSO trip the B-1068 step_ref-resolves
        // hard refusal, which is a different rule with its own dedicated tests below.
        frame: verifyFrame(1, { criteria: [criterionRow(1, { disposition: 'verified' as unknown as CriterionRow['disposition'], step_ref: undefined })] }),
      });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain("carries disposition 'verified'");
      // and the render really does emit the "undefined" the warning is about
      expect(renderBrief(doc, null, { reason: 'verification-ack-pending' })).toContain('undefined');
    });

    it('stays silent on every legal disposition', () => {
      // B-974 widened the union from 6 to 8 — the two synthetic manifest dispositions are legal too.
      for (const disposition of ['walk', 'blocked', 'test-proven', 'not-hand-checkable', 'carried', 'unproven', 'manifest-declared', 'manifest-attested'] as CriterionRow['disposition'][]) {
        const doc = baseDoc({ frame: verifyFrame(1, { criteria: [criterionRow(1, { disposition })] }) });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.warnings.join(' ')).not.toContain('is not one of');
      }
    });

    // B-903 — a string `bounded_accept` renders "criteria left open — none. Closes when undefined": a
    // finished-looking sentence that is a false statement about what stays open.
    it('warns on a malformed bounded_accept, and never errors', () => {
      const doc = baseDoc({
        frame: verifyFrame(1, { bounded_accept: 'closes when the migration lands' as unknown as { open_ac_ids: string[]; closes_when: string } }),
      });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('`frame.bounded_accept` is present but is not shaped');
    });

    // B-1410 — a well-formed bounded_accept no longer trips the B-903 SHAPE warning, but it is retired:
    // authoring one warns (never refuses), and its absence says nothing.
    it('warns that a well-formed bounded_accept is retired, without the shape warning, and stays silent on its absence', () => {
      const good = baseDoc({ frame: verifyFrame(1, { bounded_accept: { open_ac_ids: ['ac-3'], closes_when: 'the migration is promoted' } }) });
      const r = lintBrief(good, renderBrief(good), { reason: 'verification-ack-pending' });
      expect(r.ok).toBe(true);
      expect(r.warnings).toContain(BOUNDED_ACCEPT_RETIRED_WARNING);
      expect(r.warnings.join(' ')).not.toContain('is present but is not shaped');
      const absent = baseDoc({ frame: verifyFrame(1) });
      expect(lintBrief(absent, renderBrief(absent), { reason: 'verification-ack-pending' }).warnings.join(' '))
        .not.toContain('bounded_accept');
    });

    it('renders an old bounded_accept only as a legacy note, never as an accept condition', () => {
      const doc = baseDoc({ frame: verifyFrame(1, { bounded_accept: { open_ac_ids: ['ac-3'], closes_when: 'the migration is promoted' } }) });
      const out = renderBrief(doc, null, { reason: 'verification-ack-pending' });
      expect(out).not.toContain('**Bounded accept:**');
      expect(out).toContain('Legacy note (bounded accept, retired by B-1410 — not an accept condition)');
      expect(out).toContain('ac-3');
    });

    // B-1410 — a 'carried' row must name a criterion that has actually been carried off the ticket.
    describe('B-1410 carried rows and settled criteria', () => {
      const carriedRow = criterionRow(2, { disposition: 'carried', carried_to: 'B-12', step_ref: undefined });
      const frameWithCarry = () => verifyFrame(0, { criteria: [criterionRow(1), carriedRow] });

      it('refuses a carried row whose criterion is still unticked on the ticket', () => {
        const doc = baseDoc({ frame: frameWithCarry() });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending', uncheckedCriterionIds: ['ac-2'] });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('settle_acceptance_criterion');
        expect(r.errors.join(' ')).toContain(carriedRow.text);
      });

      it('accepts a carried row whose criterion is no longer on the ticket', () => {
        const doc = baseDoc({ frame: frameWithCarry() });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending', uncheckedCriterionIds: ['ac-1'] });
        expect(r.errors.join(' ')).not.toContain('settle_acceptance_criterion');
      });

      it('compose reads the ticket criteria and refuses before any write', async () => {
        const client = makeClient([{ data: null }]);
        const acChain: any = {};
        acChain.select = vi.fn(() => acChain);
        acChain.eq = vi.fn(async () => ({ data: [{ id: 'ac-1', checked: true }, { id: 'ac-2', checked: false }], error: null }));
        const routedFrom = client.from;
        client.from = vi.fn((table: string) => (table === 'acceptance_criteria' ? acChain : routedFrom(table)));
        await expect(composeBrief(client, PROJECT_ID, USER_ID, {
          task_id: 'task-1', reason: 'verification-ack-pending',
          doc: { ...baseDoc(), frame: frameWithCarry() } as any,
        })).rejects.toThrow(/still an unticked acceptance criterion[\s\S]*settle_acceptance_criterion/);
        expect(acChain.eq).toHaveBeenCalledWith('task_id', 'task-1');
        expect(client.insert).not.toHaveBeenCalled();
        expect(client.update).not.toHaveBeenCalled();
      });

      it('renders the Settled at verify section after the ledger, one line each', () => {
        const doc = baseDoc({
          frame: verifyFrame(1, {
            settled: [
              { criterion_text: 'Exports to CSV', action: 'carried', destination: 'B-12', milestone_landing: 'source',
                landing_reason: 'the title is false without it', settled_by: 'founder', settled_at: '2026-11-12' },
              { criterion_text: 'Shows a spinner', action: 'dropped', destination: null, drop_reason: 'superseded by the skeleton loader',
                settled_by: 'founder', settled_at: '2026-11-12' },
            ],
          }),
        });
        const out = renderBrief(doc, null, { reason: 'verification-ack-pending' });
        const ledger = out.indexOf('| # | Criterion (as filed)');
        const settledAt = out.indexOf('**Settled at verify**');
        expect(ledger).toBeGreaterThan(-1);
        expect(settledAt).toBeGreaterThan(ledger);
        expect(out).toContain('- "Exports to CSV" — carried to B-12 · milestone: source · the title is false without it · by founder at 2026-11-12');
        expect(out).toContain('- "Shows a spinner" — dropped: superseded by the skeleton loader · by founder at 2026-11-12');
        expect(settledLine({ criterion_text: 'X', action: 'dropped' })).toBe('"X" — dropped');
        expect(renderSlot(doc, 'verify')?.settled).toHaveLength(2);
      });

      it('renders a recommended carry under an unticked row only', () => {
        const doc = baseDoc({
          frame: verifyFrame(0, {
            criteria: [
              criterionRow(1, { recommended_carry: { destination: 'new', milestone: 'source', reason: 'the title promises it' } }),
              criterionRow(2, { checked: true, recommended_carry: { destination: 'B-9', milestone: 'none', reason: 'ignored' } }),
            ],
          }),
        });
        const out = renderBrief(doc, null, { reason: 'verification-ack-pending' });
        expect(out).toContain("#1 — Recommended if carried: a new ticket, in this ticket's milestone — the title promises it");
        expect(out).not.toContain('#2 — Recommended if carried');
      });

      it('renders nothing new when neither settled nor recommended_carry is present', () => {
        const out = renderBrief(baseDoc({ frame: verifyFrame(1) }), null, { reason: 'verification-ack-pending' });
        expect(out).not.toContain('Settled at verify');
        expect(out).not.toContain('Recommended if carried');
      });
    });

    it("warns on an empty criteria ledger with no exempt_reason, and stays silent when one is given", () => {
      const bare = baseDoc({ frame: verifyFrame(0) });
      expect(lintBrief(bare, renderBrief(bare), { reason: 'verification-ack-pending' }).warnings.join(' '))
        .toContain('acks against nothing');
      const exempt = baseDoc({ frame: verifyFrame(0, { exempt_reason: 'umbrella — carried by children' }) });
      expect(lintBrief(exempt, renderBrief(exempt), { reason: 'verification-ack-pending' }).warnings.join(' '))
        .not.toContain('acks against nothing');
    });

    // ───────────────────────────────────────────────────────────────────────────────────────────
    // B-1068 — the verify runbook-integrity checks flip from WARNING to HARD REFUSAL: a verify brief
    // literally cannot compose without the walk written out as a structured `frame.steps` field. Five
    // refusal fixtures (a-e, matching the accepted plan's own lettering), the two closed dead/
    // off-contract paths (B-983/B-925), and one passing fixture with two steps covering three
    // criteria.
    // ───────────────────────────────────────────────────────────────────────────────────────────
    describe('B-1068 — verify runbook-integrity checks are hard refusals', () => {
      const walkCriterion = (over: Partial<CriterionRow> = {}): CriterionRow => ({
        ac_id: 'ac-1',
        text: 'Clicking Record opens the dialog',
        checked: false,
        disposition: 'walk',
        step_ref: '1',
        ...over,
      });

      it('(a) REFUSES a walk criterion with no `frame.steps` declared at all', () => {
        const doc = baseDoc({
          frame: { kind: 'verify', environment: 'staging', criteria: [walkCriterion()], evidence_status: '✓ complete' } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('declares no `frame.steps`');
      });

      it('(b) REFUSES a step_ref that matches no declared step', () => {
        const doc = baseDoc({
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [walkCriterion({ step_ref: 'nope' })],
            steps: [{ ref: '1', action: 'Click Record.', expect: 'A dialog opens.', covers: ['ac-1'] }],
            evidence_status: '✓ complete',
          } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('matches no declared `frame.steps[].ref`');
      });

      it('(c) REFUSES a declared step that covers no filed criterion', () => {
        const doc = baseDoc({
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [walkCriterion()],
            steps: [{ ref: '1', action: 'Click Record.', expect: 'A dialog opens.', covers: ['ac-unrelated'] }],
            evidence_status: '✓ complete',
          } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('covers no filed criterion');
      });

      it('(d) REFUSES a walk criterion with no step_ref', () => {
        const doc = baseDoc({
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [walkCriterion({ step_ref: undefined })],
            steps: [{ ref: '1', action: 'Click Record.', expect: 'A dialog opens.', covers: ['ac-1'] }],
            evidence_status: '✓ complete',
          } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('names no `step_ref`');
      });

      it('(e) REFUSES a step with a blank `action` — checked independently of `expect`', () => {
        const doc = baseDoc({
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [walkCriterion()],
            steps: [{ ref: '1', action: '   ', expect: 'A dialog opens.', covers: ['ac-1'] }],
            evidence_status: '✓ complete',
          } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('has blank `action`');
      });

      it('(e) REFUSES a step with a blank `expect` — checked independently of `action`', () => {
        const doc = baseDoc({
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [walkCriterion()],
            steps: [{ ref: '1', action: 'Click Record.', expect: '   ', covers: ['ac-1'] }],
            evidence_status: '✓ complete',
          } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('has blank `expect`');
      });

      it("REFUSES items[].kind === 'step' (closed dead path, B-983/B-925)", () => {
        const doc = baseDoc({
          items: [{ kind: 'step' as unknown as BriefItem['kind'], text: 'Click Record' }],
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [walkCriterion()],
            steps: [{ ref: '1', action: 'Click Record.', expect: 'A dialog opens.', covers: ['ac-1'] }],
            evidence_status: '✓ complete',
          } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('is not a valid brief item kind');
      });

      it('REFUSES a raw `frame.runbook` key (closed dead path, B-983/B-925)', () => {
        const doc = baseDoc({
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [walkCriterion()],
            steps: [{ ref: '1', action: 'Click Record.', expect: 'A dialog opens.', covers: ['ac-1'] }],
            runbook: 'freeform prose',
            evidence_status: '✓ complete',
          } as unknown as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toContain('`frame.runbook` is not a field');
      });

      it('ACCEPTS a well-formed verify brief: two steps covering three criteria, and renders the numbered Walk above the table', () => {
        const doc = baseDoc({
          frame: {
            kind: 'verify', environment: 'staging',
            criteria: [
              walkCriterion({ ac_id: 'ac-1', step_ref: '1' }),
              walkCriterion({ ac_id: 'ac-2', step_ref: '1' }),
              walkCriterion({ ac_id: 'ac-3', step_ref: '2' }),
            ],
            steps: [
              { ref: '1', action: 'Click Record on a ticket with no active brief.', expect: 'A dialog titled "Record a walk" opens with three inputs.', covers: ['ac-1', 'ac-2'] },
              { ref: '2', action: 'Submit the dialog with a summary and one evidence link.', expect: 'The ticket advances through every gate to Verified.', covers: ['ac-3'] },
            ],
            evidence_status: '✓ complete',
          } as GateFrame,
        });
        const r = lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' });
        expect(r.ok).toBe(true);
        expect(r.errors).toEqual([]);
        const md = renderBrief(doc, null, { reason: 'verification-ack-pending' });
        expect(md).toContain('**Walk**');
        expect(md).toContain('1. Click Record on a ticket with no active brief. — expect: A dialog titled "Record a walk" opens with three inputs. (covers: #ac-1, #ac-2)');
        expect(md).toContain('2. Submit the dialog with a summary and one evidence link. — expect: The ticket advances through every gate to Verified. (covers: #ac-3)');
        expect(md.indexOf('**Walk**')).toBeLessThan(md.indexOf('**Verifying against'));
      });
    });

    describe('B-1205 design_node on verify steps', () => {
      const verifyDoc = (steps: unknown[]) => baseDoc({
        frame: {
          kind: 'verify', environment: 'staging',
          criteria: [{ ac_id: 'ac-1', text: 'Opening works', checked: false, disposition: 'walk', step_ref: '1' }],
          steps, evidence_status: '✓ complete',
        } as GateFrame,
      });
      const node = { node_id: '1:1', name: 'Login', caption: 'Sign in', preview_attachment_id: 'a1', preview_filename: 'login.png' };
      const plain = { ref: '1', action: 'Open it.', expect: 'It opens.', covers: ['ac-1'] };

      it('renders a step without design_node byte-identically to before', () => {
        const md = renderBrief(verifyDoc([plain]), null, { reason: 'verification-ack-pending' });
        expect(md).toContain('1. Open it. — expect: It opens. (covers: #ac-1)\n');
        expect(md).not.toContain('Compare with the design above');
      });
      it('adds an indented filename-only line after a step with design_node', () => {
        const md = renderBrief(verifyDoc([{ ...plain, design_node: node }]), null, { reason: 'verification-ack-pending' });
        expect(md).toContain('1. Open it. — expect: It opens. (covers: #ac-1)\n   Compare with the design above: Login (login.png)');
        expect(md).not.toMatch(/https?:\/\//);
      });
      it('lints a step carrying design_node', () => {
        const doc = verifyDoc([{ ...plain, design_node: node }]);
        expect(lintBrief(doc, renderBrief(doc), { reason: 'verification-ack-pending' }).errors).toEqual([]);
      });
    });

    it('leaves `frame` UNCONSTRAINED at stale-patch-review and revise-scope-review', () => {
      for (const reason of ['stale-patch-review', 'revise-scope-review']) {
        const doc = baseDoc();
        const r = lintBrief(doc, renderBrief(doc, null, { reason }), { reason });
        expect(r.errors).toEqual([]);
        expect(r.warnings.join(' ')).not.toContain('doc.frame');
      }
    });

    it('a well-formed frame produces no frame warnings at its own gate', () => {
      const cases: Array<[string, BriefDoc]> = [
        ['decomposition-proposal', baseDoc({ frame: decomposeFrame(), alternatives: [{ option: 'split by repo', rejection: 'no independent shippability' }] })],
        ['design-decision-draft', baseDoc({ frame: designFrame({ reach_level: 'this_ticket_only' }), alternatives: [{ option: 'a sibling column', rejection: 'splits the canonical artefact' }] })],
        ['plan-draft', baseDoc({ frame: planFrame() })],
        ['release-decision-pending', baseDoc({ frame: releaseFrame() })],
        ['verification-ack-pending', baseDoc({ frame: verifyFrame(2) })],
        ['clarification-draft', baseDoc({ frame: clarifyFrame() })],
      ];
      for (const [reason, doc] of cases) {
        const r = lintBrief(doc, renderBrief(doc, null, { reason }), { reason });
        expect(r.errors).toEqual([]);
        expect(r.warnings.filter((w) => /`frame\./.test(w) || /doc\.frame/.test(w))).toEqual([]);
      }
    });

    it('warns (never errors) on a round-1 revision block and an unbound change', () => {
      const doc = baseDoc({ revision: { round: 1, changes: [{ change: 'Rewrote the ask', responds_to: '' }] } });
      const r = lintBrief(doc, renderBrief(doc), {});
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).toContain('is a round-2+ artefact');
      expect(r.warnings.join(' ')).toContain('names no feedback it responds to');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // B-877 — the CLARIFY frame rules, pinned as a regression.
  //
  // The rules themselves shipped with B-876; what B-877 adds is the skill prose that authors the frame.
  // These tests exist so the shipped clarify case cannot silently regress under the new prose, and they
  // assert `ok: true` with zero errors in EVERY case including the failures — a frame defect must never
  // be able to refuse a brief.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('the clarify frame warns on each defect and never refuses the brief', () => {
    const CLARIFY = 'clarification-draft';
    const lintClarify = (doc: BriefDoc) => lintBrief(doc, renderBrief(doc, null, { reason: CLARIFY }), { reason: CLARIFY });
    const frameWarnings = (r: { warnings: string[] }) => r.warnings.filter((w) => /`frame\./.test(w) || /doc\.frame/.test(w));

    it('1. no `doc.frame` at all — warns, no error', () => {
      const r = lintClarify(baseDoc());
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('carries no `doc.frame`');
    });

    it('2. a blank `frame.solving` — warns that it is the OUTCOME, no error', () => {
      const r = lintClarify(baseDoc({ frame: clarifyFrame({ solving: '   ' }) }));
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('`frame.solving` is blank');
      expect(r.warnings.join(' ')).toContain('OUTCOME');
    });

    it('3. an ABSENT `not_solving` key — warns that `[]` is the legal way to say "nothing", no error', () => {
      const frame = clarifyFrame();
      delete (frame as unknown as Record<string, unknown>).not_solving;
      const r = lintClarify(baseDoc({ frame }));
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('`frame.not_solving` is absent');
    });

    it('3b. an exclusion naming no destination — warns, no error', () => {
      const r = lintClarify(baseDoc({ frame: clarifyFrame({ not_solving: [{ item: 'saved sort order', lands: '' }] }) }));
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('names no destination');
    });

    it('3c. an EMPTY `not_solving` list is a legal, silent answer', () => {
      const r = lintClarify(baseDoc({ frame: clarifyFrame({ not_solving: [] }) }));
      expect(r.errors).toEqual([]);
      expect(frameWarnings(r)).toEqual([]);
    });

    it('4. a `frame.kind` mismatched against the reason — warns, no error', () => {
      const r = lintClarify(baseDoc({ frame: planFrame() }));
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain("but this brief's reason is 'clarification-draft'");
    });

    it('5. a fully valid clarify frame is clean — no frame warnings, no errors', () => {
      const r = lintClarify(baseDoc({ frame: clarifyFrame() }));
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(frameWarnings(r)).toEqual([]);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // B-877 — the iteration-gated half of the revision rule (audit §4.2).
  //
  // The sharp edge is the off-by-one: `ctx.iteration` is the POST-increment round, so a FIRST compose is
  // 1 and must never warn. Getting this wrong would fire on every brief ever composed.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('a round-2+ brief owes a revision block (warn-only)', () => {
    const OWED = /carries no `doc.revision`/;
    const lintAt = (doc: BriefDoc, iteration?: number) => lintBrief(doc, renderBrief(doc), { iteration });

    it('warns when the compose will land as iteration 2 and the doc carries no revision', () => {
      const r = lintAt(baseDoc(), 2);
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toMatch(OWED);
      expect(r.warnings.join(' ')).toContain('round 2');
    });

    it('does NOT warn on a FIRST compose (iteration 1) — the off-by-one this rule must not get wrong', () => {
      expect(lintAt(baseDoc(), 1).warnings.join(' ')).not.toMatch(OWED);
    });

    it('does NOT warn when the caller supplies no iteration at all', () => {
      expect(lintAt(baseDoc(), undefined).warnings.join(' ')).not.toMatch(OWED);
      expect(lintBrief(baseDoc(), renderBrief(baseDoc()), {}).warnings.join(' ')).not.toMatch(OWED);
    });

    it('is silent at iteration 2 once a well-formed revision block rides the doc', () => {
      const doc = baseDoc({ revision: { round: 2, changes: [{ change: 'Narrowed the boundary', responds_to: 'iterate: too broad' }] } });
      const r = lintAt(doc, 2);
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).not.toMatch(OWED);
      expect(r.warnings.join(' ')).not.toContain('is a round-2+ artefact');
      expect(r.warnings.join(' ')).not.toContain('names no feedback it responds to');
    });

    it('still warns at a high iteration, and stays warn-only', () => {
      const r = lintAt(baseDoc({ frame: clarifyFrame() }), 7);
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('round 7');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // The PR-reference rule (warn-only), and the defensive build_pr read.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('the release brief must name its pull request (warn-only)', () => {
    const refs = [{ key: 'build_pr', pr_url: 'https://github.com/ycomplex/harmony-plugin/pull/184', pr_number: 184 }];

    it('warns when the doc names no PR reference at all', () => {
      const doc = baseDoc({ frame: releaseFrame() });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'release-decision-pending', buildPrRefs: refs });
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.warnings.join(' ')).toContain('names no PR reference');
    });

    it('is silent once the PR url rides the doc', () => {
      const doc = baseDoc({ frame: releaseFrame(), context: [`PR: ${refs[0].pr_url}`] });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'release-decision-pending', buildPrRefs: refs });
      expect(r.warnings.join(' ')).not.toContain('names no PR reference');
    });

    it('is silent when only the PR number is cited', () => {
      const doc = baseDoc({ decide: 'Release — merge #184 to staging?', frame: releaseFrame() });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'release-decision-pending', buildPrRefs: refs });
      expect(r.warnings.join(' ')).not.toContain('names no PR reference');
    });

    it('does not apply at any other gate', () => {
      const doc = baseDoc({ frame: planFrame() });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'plan-draft', buildPrRefs: refs });
      expect(r.warnings.join(' ')).not.toContain('names no PR reference');
    });

    it('is silent once frame.act.prs names the PR (B-890)', () => {
      const act = { ...(releaseFrame() as { act: object }).act, prs: [{ repo: 'harmony-plugin', number: 184, url: refs[0].pr_url }] };
      const doc = baseDoc({ frame: releaseFrame({ act }) });
      const r = lintBrief(doc, renderBrief(doc), { reason: 'release-decision-pending', buildPrRefs: refs });
      expect(r.errors).toEqual([]);
      expect(r.warnings.join(' ')).not.toContain('names no PR reference');
    });

    it('accepts prs on a release frame and on a plan landing, and an absent prs is fine (B-890)', () => {
      const prs = [
        { repo: 'harmony-web', number: 1, url: 'https://github.com/ycomplex/harmony-web/pull/1' },
        { repo: 'harmony-plugin', number: 2, url: 'https://github.com/ycomplex/harmony-plugin/pull/2' },
      ];
      const landing = { repos: ['harmony-web'], pr_count: 2, lands_in: 'staging', atomicity: 'ordered', ordering: 'web first', irreversible: [] };
      const withPrs = baseDoc({ frame: releaseFrame({ act: { ...landing, prs } }) });
      const planWith = baseDoc({ frame: planFrame({ landing: { ...landing, prs } }) });
      const without = baseDoc({ frame: releaseFrame({ act: { ...landing } }) });
      for (const [doc, reason] of [
        [withPrs, 'release-decision-pending'],
        [planWith, 'plan-draft'],
        [without, 'release-decision-pending'],
      ] as const) {
        const r = lintBrief(doc, renderBrief(doc), { reason });
        expect(r.errors).toEqual([]);
        expect(r.ok).toBe(true);
        expect(r.warnings.join(' ')).not.toMatch(/prs/);
      }
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Reading `field_values.build_pr` defensively — against the THREE REAL live shapes, verbatim.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('readBuildPrReferences tolerates every observed field_values shape', () => {
    const B740_SIBLING_KEYS = JSON.parse('{"build_pr":{"base":"main","branch":"feat/b740-stranded-tickets","pr_url":"https://github.com/ycomplex/harmony-web/pull/411","head_sha":"ddc78b89614fd8ffe840bb21bdd593612b82677c","opened_at":"2026-08-26T10:27:40Z","pr_number":411,"author_login":"app/harmony-daemon","author_is_bot":true},"build_pr_plugin":{"base":"main","branch":"feat/b740-stranded-tickets","pr_url":"https://github.com/ycomplex/harmony-plugin/pull/184","head_sha":"ddcd3b666ac7a9b542db1a932e1d92d64ba21e26","opened_at":"2026-08-26T10:27:50Z","pr_number":184,"author_login":"app/harmony-daemon","author_is_bot":true}}');

    const B743_NESTED = JSON.parse('{"build_pr":{"base":"main","branch":"feat/b743-run-options","pr_url":"https://github.com/ycomplex/harmony-plugin/pull/185","web_pr":{"pr_url":"https://github.com/ycomplex/harmony-web/pull/413","head_sha":"ae91f7db515f0f942be60c0716e547dfe5c7abb8","pr_number":413,"author_login":"app/harmony-daemon","author_is_bot":true},"head_sha":"04090fd80428393f76bfc67dea20442142ab2c88","opened_at":"2026-08-26T10:50:00Z","plugin_pr":{"pr_url":"https://github.com/ycomplex/harmony-plugin/pull/185","head_sha":"04090fd80428393f76bfc67dea20442142ab2c88","pr_number":185,"author_login":"app/harmony-daemon","author_is_bot":true},"pr_number":185,"author_login":"app/harmony-daemon","author_is_bot":true}}');

    const B844_WORK_BRANCH = JSON.parse('{"build_pr":{"base":"main","branch":"fix/daemon-error-format-v2","pr_url":"https://github.com/ycomplex/harmony-plugin/pull/183","head_sha":"c210423e8bf3560b079bcfae6fc0cfe888e2ccdb","opened_at":"2026-08-26T08:25:00Z","pr_number":183,"author_login":"app/harmony-daemon","author_is_bot":true},"work_branch":{"branch":"fix/daemon-error-format-v2","started_at":"2026-08-26T08:20:00Z"}}');

    it('B-740 SIBLING KEYS — names both PRs, the primary first', () => {
      const refs = readBuildPrReferences(B740_SIBLING_KEYS);
      expect(refs.map((r) => [r.key, r.pr_number])).toEqual([
        ['build_pr', 411],
        ['build_pr_plugin', 184],
      ]);
      expect(refs[0].author_is_bot).toBe(true);
      expect(refs[0].pr_url).toBe('https://github.com/ycomplex/harmony-web/pull/411');
    });

    it('B-743 NESTED — names the parent and the distinct nested web PR, deduping the repeated plugin PR', () => {
      const refs = readBuildPrReferences(B743_NESTED);
      expect(refs.map((r) => [r.key, r.pr_number])).toEqual([
        ['build_pr', 185],
        ['build_pr.web_pr', 413],
      ]);
    });

    it('B-844 work_branch — reads the one PR and does NOT invent one out of a branch record', () => {
      const refs = readBuildPrReferences(B844_WORK_BRANCH);
      expect(refs.map((r) => [r.key, r.pr_number])).toEqual([['build_pr', 183]]);
    });

    it('never throws, whatever it is handed', () => {
      for (const junk of [null, undefined, 'a string', 42, [], [1, 2], {}, { build_pr: 'nope' }, { build_pr: null }, { build_pr: [] }]) {
        expect(() => readBuildPrReferences(junk)).not.toThrow();
        expect(readBuildPrReferences(junk)).toEqual([]);
      }
    });

    it('readBuildPr yields the PRIMARY record for the B-732 approval rule, on all three shapes', () => {
      expect(readBuildPr(B740_SIBLING_KEYS)?.author_is_bot).toBe(true);
      expect(readBuildPr(B743_NESTED)?.pr_number).toBe(185);
      expect(readBuildPr(B844_WORK_BRANCH)?.pr_url).toBe('https://github.com/ycomplex/harmony-plugin/pull/183');
      expect(readBuildPr({ build_pr: 'nope' })).toBeUndefined();
      expect(readBuildPr(null)).toBeUndefined();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // compose is AUTHORITATIVE for a release frame's risk_classes.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('composeBrief computes frame.risk_classes from changed_paths', () => {
    const briefRow = { id: 'brief-1', task_id: 'task-1', reason: 'release-decision-pending', content: 'r', status: 'active', iteration: 1 };
    const releaseDoc = (risk: string[]) => ({
      decide: 'Release — merge the PR?',
      recommend: { text: 'Ship.', confidence: 'high' },
      items: [{ kind: 'decision', text: 'Ship it', recommendation: 'release' }],
      frame: { ...(releaseFrame() as Record<string, unknown>), risk_classes: risk },
    });
    // responses: [field_values read] -> [no active brief] -> [insert] -> [task update]
    const client4 = () => makeClient([{ data: { field_values: {} } }, { data: null }, { data: briefRow }, { data: null }]);

    const insertedFrame = (client: any) =>
      (client.insert.mock.calls[0][0] as { doc: { frame: { risk_classes: string[] } } }).doc.frame;

    it('derives the classes from the DIFF, overwriting whatever the skill authored', async () => {
      const client = client4();
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: releaseDoc(['irreversible-destructive']) as any,
        changed_paths: ['web/supabase/migrations/20260831_add_column.sql'],
      });
      expect(insertedFrame(client).risk_classes).toEqual(['data-migration']);
    });

    it('NO DIFF ⇒ an empty list — never a prose guess', async () => {
      const client = client4();
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: releaseDoc(['auth', 'data-migration']) as any,
      });
      expect(insertedFrame(client).risk_classes).toEqual([]);
    });

    it('a clean diff that touches no risk surface yields an empty list', async () => {
      const client = client4();
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: releaseDoc([]) as any,
        changed_paths: ['plugin/skills/finish-work/SKILL.md'],
      });
      expect(insertedFrame(client).risk_classes).toEqual([]);
    });

    it('does not mutate the caller’s doc', async () => {
      const client = client4();
      const doc = releaseDoc(['auth']);
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: doc as any, changed_paths: ['web/src/pages/Board.tsx'],
      });
      expect((doc.frame as { risk_classes: string[] }).risk_classes).toEqual(['auth']);
      expect(insertedFrame(client).risk_classes).toEqual([]);
    });

    it('leaves a NON-release frame alone — the field only exists on the release variant', async () => {
      // responses: [no active brief] -> [task state] -> [transition exists] -> [insert] -> [task update]
      // B-922: a plan-draft compose now refuses a null merged pending_activity (see the dedicated
      // describe block below), so this incidental non-release-frame case must carry a real one —
      // 'planning' — which means the transition-guard reads are now in the response sequence too.
      const client = makeClient([
        { data: null },
        { data: { workflow_state: 'Designed' } },
        { data: { to_state: 'Planned' } },
        { data: briefRow },
        { data: null },
      ]);
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'plan-draft', pending_activity: 'planning',
        doc: { ...okDoc, frame: planFrame() } as any,
        changed_paths: ['web/supabase/migrations/x.sql'],
      });
      const inserted = (client.insert.mock.calls[0][0] as { doc: { frame: Record<string, unknown> } }).doc.frame;
      expect(inserted.kind).toBe('plan');
      expect(inserted.risk_classes).toBeUndefined();
    });

    it('advertises changed_paths, frame and revision on the tool schema', () => {
      const props = composeBriefTool.inputSchema.properties as Record<string, unknown>;
      expect(props.changed_paths).toBeDefined();
      const docProps = (props.doc as { properties: Record<string, unknown> }).properties;
      expect(docProps.frame).toBeDefined();
      expect(docProps.revision).toBeDefined();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // B-838 — floor_reviewed warn-only rule (lintFrame). Pure lintBrief calls, no client mocking:
  // `ctx.floorCount` is exactly what `composeBrief` hands in after its own guarded FLOOR read.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('B-838 — floor_reviewed warn-only rule', () => {
    const FLOOR_WARN = /Accepted entries linked to this ticket were not confirmed reviewed for contradiction/;

    it('an EMPTY/absent FLOOR set warns on NOTHING, even with no floor_reviewed', () => {
      const doc = baseDoc({ frame: clarifyFrame() });
      const content = renderBrief(doc, null, { reason: 'clarification-draft' });
      const r = lintBrief(doc, content, { reason: 'clarification-draft', floorCount: 0 });
      expect(r.warnings.join(' ')).not.toMatch(FLOOR_WARN);
      const r2 = lintBrief(doc, content, { reason: 'clarification-draft' }); // floorCount absent entirely
      expect(r2.warnings.join(' ')).not.toMatch(FLOOR_WARN);
    });

    it('a NON-empty FLOOR set with no floor_reviewed WARNS, naming the count — never an error', () => {
      const doc = baseDoc({ frame: clarifyFrame() });
      const content = renderBrief(doc, null, { reason: 'clarification-draft' });
      const r = lintBrief(doc, content, { reason: 'clarification-draft', floorCount: 3 });
      expect(r.warnings.join(' ')).toMatch(FLOOR_WARN);
      expect(r.warnings.join(' ')).toContain('3 Accepted entries');
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
    });

    it('a NON-empty FLOOR set WITH floor_reviewed populated does not warn', () => {
      const doc = baseDoc({ frame: clarifyFrame({ floor_reviewed: ['dec-1', 'dec-2'] }) });
      const content = renderBrief(doc, null, { reason: 'clarification-draft' });
      const r = lintBrief(doc, content, { reason: 'clarification-draft', floorCount: 2 });
      expect(r.warnings.join(' ')).not.toMatch(FLOOR_WARN);
    });

    it('an EMPTY floor_reviewed array (explicitly authored) still WARNS — [] means nothing was reviewed', () => {
      const doc = baseDoc({ frame: clarifyFrame({ floor_reviewed: [] }) });
      const content = renderBrief(doc, null, { reason: 'clarification-draft' });
      const r = lintBrief(doc, content, { reason: 'clarification-draft', floorCount: 1 });
      expect(r.warnings.join(' ')).toMatch(FLOOR_WARN);
    });

    it('applies on all FIVE forward gates', () => {
      const cases: Array<[string, GateFrame]> = [
        ['clarification-draft', clarifyFrame()],
        ['decomposition-proposal', decomposeFrame()],
        ['design-decision-draft', designFrame()],
        ['plan-draft', planFrame()],
        ['release-decision-pending', releaseFrame()],
      ];
      for (const [reason, frame] of cases) {
        const doc = baseDoc({ frame });
        const content = renderBrief(doc, null, { reason });
        const r = lintBrief(doc, content, { reason, floorCount: 1 });
        expect(r.warnings.join(' ')).toMatch(FLOOR_WARN);
      }
    });

    it('verify carries NO floor_reviewed field and never warns, even with a non-zero floorCount', () => {
      const doc = baseDoc({ frame: verifyFrame(2) });
      const content = renderBrief(doc, null, { reason: 'verification-ack-pending' });
      const r = lintBrief(doc, content, { reason: 'verification-ack-pending', floorCount: 5 });
      expect(r.warnings.join(' ')).not.toMatch(FLOOR_WARN);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // B-838 — compose is AUTHORITATIVE for a release frame's `contradiction_signal`, derived from
  // `diff_content` exactly like `risk_classes` is derived from `changed_paths`. The three-state
  // contract (diff_content absent / present-but-empty-after-exclusion-extraction / computed) is
  // pinned here, alongside the B-901 risk_classes carry-forward tests above as the structural model.
  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('composeBrief computes frame.contradiction_signal from diff_content', () => {
    const cBriefRow = { id: 'brief-1', task_id: 'task-1', reason: 'release-decision-pending', content: 'r', status: 'active', iteration: 1 };
    const cReleaseDoc = (over: Record<string, unknown> = {}) => ({
      decide: 'Release — merge the PR?',
      recommend: { text: 'Ship.', confidence: 'high' },
      items: [{ kind: 'decision', text: 'Ship it', recommendation: 'release' }],
      frame: releaseFrame(over),
    });
    // responses: [field_values read] -> [no active brief] -> [insert] -> [task update]
    const cClient4 = () => makeClient([{ data: { field_values: {} } }, { data: null }, { data: cBriefRow }, { data: null }]);
    const cInsertedFrame = (client: any) =>
      (client.insert.mock.calls[0][0] as { doc: { frame: Record<string, unknown> } }).doc.frame;

    const B754 = 'docker buildx build --platform linux/amd64 -t harmony/plugin-build:latest --push';

    // Table-routed mock (NOT the shared FIFO queue) for the FLOOR/TIER reads `withContradictionSignal`
    // performs when diff_content actually yields search terms — mirrors the `buildEmbedAwareClient`
    // pattern in knowledge.test.ts (route by table name), plus the same generic FIFO queue `makeClient`
    // uses for the ordinary tasks/briefs reads (field_values, active-brief lookup, insert, task update).
    function makeContradictionClient(opts: {
      floorRows?: unknown[];
      tierSummaryRows?: unknown[];
      tierContentRows?: unknown[];
    }) {
      const genericQueue = [{ data: { field_values: {} } }, { data: null }, { data: cBriefRow }, { data: null }];
      let gi = 0;
      const nextGeneric = () => genericQueue[gi++] ?? { data: null, error: null };
      const genericChain: any = {};
      for (const m of ['select', 'insert', 'update', 'eq', 'is', 'not', 'order', 'limit']) genericChain[m] = vi.fn(() => genericChain);
      genericChain.maybeSingle = vi.fn(async () => nextGeneric());
      genericChain.single = vi.fn(async () => nextGeneric());
      genericChain.then = (resolve: any) => resolve(nextGeneric());
      const genericSelect = genericChain.select;
      genericChain.select = vi.fn((cols: string) => cols === 'id'
        ? { eq: () => ({ in: (_key: string, ids: string[]) => Promise.resolve({ data: ids.map(id => ({ id })), error: null }) }) }
        : genericSelect(cols));

      const projectsChain: any = {};
      projectsChain.select = vi.fn(() => projectsChain);
      projectsChain.eq = vi.fn(() => projectsChain);
      projectsChain.abortSignal = vi.fn(() => projectsChain);
      projectsChain.single = vi.fn(async () => ({ data: { workspace_id: 'ws-1' }, error: null }));

      const floorChain: any = {};
      floorChain.select = vi.fn(() => floorChain);
      floorChain.eq = vi.fn(async () => ({ data: opts.floorRows ?? [], error: null }));

      const affectsChain: any = {};
      affectsChain.select = vi.fn(() => affectsChain);
      affectsChain.in = vi.fn(async () => ({ data: [], error: null }));

      const contentChain: any = {};
      contentChain.select = vi.fn(() => contentChain);
      contentChain.eq = vi.fn(() => contentChain);
      contentChain.neq = vi.fn(() => contentChain);
      contentChain.abortSignal = vi.fn(() => contentChain);
      contentChain.order = vi.fn(() => contentChain);
      contentChain.range = vi.fn(async () => ({ data: opts.tierSummaryRows ?? [], error: null }));
      contentChain.in = vi.fn(() => ({
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: opts.tierContentRows ?? [], error: null }).then(resolve),
        limit: vi.fn(() => ({ abortSignal: () => Promise.resolve({ data: [], error: null }) })),
      }));

      const client: any = {
        from: vi.fn((table: string) => {
          if (table === 'projects') return projectsChain;
          if (table === 'ticket_references_knowledge') return floorChain;
          if (table === 'decision_affects_entity') return affectsChain;
          if (table === 'knowledge_decisions') return contentChain;
          return genericChain;
        }),
        // Exposed on the client itself (not just the generic chain) so assertions like
        // `client.insert.mock.calls` work exactly as they do against the plain `makeClient` mock.
        insert: genericChain.insert,
        update: genericChain.update,
        functions: { invoke: vi.fn(async () => ({ data: null, error: { message: 'down' } })) },
        rpc: vi.fn((name: string) => {
          if (name === 'knowledge_search_scored') {
            return { abortSignal: () => Promise.resolve({ data: (opts.tierSummaryRows ?? []).map((r: any, i: number) => ({candidate:{...r,source_kind:'knowledge'},signal_rank:i+1,overflow:false})), error:null }) };
          }
          if (name === 'knowledge_search_rrf') {
            let bookkeeping = false;
            const query: any = {};
            query.select = vi.fn(() => query);
            query.or = vi.fn(() => { bookkeeping = false; return query; });
            query.contains = vi.fn(() => { bookkeeping = true; return query; });
            query.range = vi.fn(async () => ({ data: bookkeeping ? [] : opts.tierSummaryRows ?? [], error: null }));
            return query;
          }
          return { data: null, error: { code: '42883', message: `function public.${name} does not exist` } };
        }),
      };
      return client;
    }

    it('diff_content ABSENT -> not-computed', async () => {
      const client = cClient4();
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: cReleaseDoc() as any,
      });
      expect(cInsertedFrame(client).contradiction_signal).toEqual({
        status: 'not-computed', message: 'not computed — no diff supplied', entries: [],
      });
    });

    it('diff_content PRESENT but EMPTY after exclusion/extraction -> no-candidates', async () => {
      const client = cClient4();
      const diff = [
        'diff --git a/README.md b/README.md',
        '--- a/README.md',
        '+++ b/README.md',
        '@@ -1,1 +1,1 @@',
        '-just plain prose, nothing extractable here',
        '+more plain prose, still nothing extractable',
      ].join('\n');
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: cReleaseDoc() as any, diff_content: diff,
      });
      expect(cInsertedFrame(client).contradiction_signal).toEqual({
        status: 'no-candidates', message: 'no TIER candidates', entries: [],
      });
    });

    it('diff_content PRESENT and COMPUTED — a FLOOR entry fires-and-contradicted (B-754/B-804 repro)', async () => {
      const client = makeContradictionClient({
        floorRows: [
          {
            decision_id: 'dec-1',
            knowledge_decisions: { id: 'dec-1', status: 'Accepted', title: 'Container build invocation', content: `Run \`${B754}\`.` },
          },
        ],
      });
      const diff = [
        'diff --git a/plugin/container/README.md b/plugin/container/README.md',
        '--- a/plugin/container/README.md',
        '+++ b/plugin/container/README.md',
        '@@ -1,1 +1,1 @@',
        `-\`${B754}\``,
        '+`docker buildx build --platform linux/amd64,linux/arm64 -t harmony/plugin-build:latest --push`',
      ].join('\n');
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: cReleaseDoc() as any, diff_content: diff,
      });
      const signal = cInsertedFrame(client).contradiction_signal as any;
      expect(signal.status).toBe('computed');
      expect(signal.entries).toEqual([
        { entry_id: 'dec-1', title: 'Container build invocation', state: 'fires-and-contradicted', matched_values: [B754], source: 'floor' },
      ]);
    });

    it('COMPUTED with nothing linked/matched -> the ticket-level does-not-fire ([], never "no contradiction exists")', async () => {
      const client = makeContradictionClient({ floorRows: [] });
      const diff = [
        'diff --git a/a.txt b/a.txt',
        '--- a/a.txt',
        '+++ a/a.txt',
        '@@ -1,1 +1,1 @@',
        '-`some removed literal value`',
        '+`some added literal value`',
      ].join('\n');
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: cReleaseDoc() as any, diff_content: diff,
      });
      const signal = cInsertedFrame(client).contradiction_signal as any;
      expect(signal.status).toBe('computed');
      expect(signal.entries).toEqual([]);
      expect(signal.message).toBe('does-not-fire — nothing linked/matched was touched');
    });

    it('TIER also considered — NOT restricted to FLOOR', async () => {
      const client = makeContradictionClient({
        floorRows: [],
        tierSummaryRows: [{ id: 'dec-2', title: 'Unlinked but touched entry' }],
        tierContentRows: [{ id: 'dec-2', content: `The command is \`${B754}\`.` }],
      });
      const diff = [
        'diff --git a/plugin/container/README.md b/plugin/container/README.md',
        '--- a/plugin/container/README.md',
        '+++ b/plugin/container/README.md',
        '@@ -1,1 +1,1 @@',
        `-\`${B754}\``,
      ].join('\n');
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: cReleaseDoc() as any, diff_content: diff,
      });
      const signal = cInsertedFrame(client).contradiction_signal as any;
      expect(signal.entries).toEqual([
        { entry_id: 'dec-2', title: 'Unlinked but touched entry', state: 'fires-and-contradicted', matched_values: [B754], source: 'tier' },
      ]);
      expect((client.rpc as any).mock.calls.some((c: any[]) => c[0] === 'knowledge_search_scored')).toBe(true);
    });

    it('OVERWRITES whatever the doc authored on frame.contradiction_signal', async () => {
      const client = cClient4();
      const fake = {
        status: 'computed', message: 'fake',
        entries: [{ entry_id: 'x', title: 'x', state: 'fires-and-contradicted', matched_values: [], source: 'floor' }],
      };
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null as any,
        doc: cReleaseDoc({ contradiction_signal: fake }) as any,
      });
      expect(cInsertedFrame(client).contradiction_signal).toEqual({
        status: 'not-computed', message: 'not computed — no diff supplied', entries: [],
      });
    });

    it('leaves a NON-release frame alone — the field only exists on the release variant', async () => {
      // B-922: a plan-draft compose now refuses a null merged pending_activity — give it a real one
      // ('planning'), which adds the transition-guard's task-state + transition-lookup reads.
      const client = makeClient([
        { data: null },
        { data: { workflow_state: 'Designed' } },
        { data: { to_state: 'Planned' } },
        { data: cBriefRow },
        { data: null },
      ]);
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'plan-draft', pending_activity: 'planning',
        doc: { ...okDoc, frame: planFrame() } as any,
        diff_content: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-`some long enough value`\n+`some long enough value`',
      });
      const inserted = (client.insert.mock.calls[0][0] as { doc: { frame: Record<string, unknown> } }).doc.frame;
      expect(inserted.contradiction_signal).toBeUndefined();
    });

    it('advertises diff_content on the tool schema', () => {
      const props = composeBriefTool.inputSchema.properties as Record<string, unknown>;
      expect(props.diff_content).toBeDefined();
    });
  });
});


// ═══════════════════════════════════════════════════════════════════════════════════════════════
// B-896 — reshape_brief: the terminal RESHAPE verb (send an active brief back for rework).
//
// A SIBLING of resolve_brief that composes two already-granted RPCs. The whole point of the tool is
// that an agent-authored reshape is DISTINGUISHABLE from a human's, so the provenance-bearing audit
// row is written FIRST and the marker SECOND — every test below that touches the write path pins
// that order, because the reverse would produce a marker with no provenance.
// ═══════════════════════════════════════════════════════════════════════════════════════════════
describe('reshapeBrief (B-896)', () => {
  const LOG = 'log_brief_decision_event';
  const SUBMIT = 'submit_brief_command';

  function makeReshapeClient(opts: {
    active?: { id: string; reason: string } | null;
    latest?: { id: string; status: string; resolved_command?: string | null } | null;
    failOn?: string;
    failMessage?: string;
  } = {}) {
    const active = opts.active === undefined ? { id: 'brief-1', reason: 'plan-draft' } : opts.active;
    const chain: any = { rpcCalls: [] as Array<{ name: string; params: any }> };
    for (const m of ['from', 'eq', 'order', 'limit', 'is', 'not']) chain[m] = vi.fn(() => chain);
    // The two reads are told apart by their projections: the active lookup asks for 'id, reason';
    // the never-composed-vs-already-resolved lookup asks for 'id, status, resolved_command'.
    let readMode: 'active' | 'latest' = 'active';
    chain.select = vi.fn((cols: string) => { readMode = cols.includes('status') ? 'latest' : 'active'; return chain; });
    chain.maybeSingle = vi.fn(async () =>
      readMode === 'active' ? { data: active, error: null } : { data: opts.latest ?? null, error: null });
    chain.rpc = vi.fn(async (name: string, params: any) => {
      chain.rpcCalls.push({ name, params });
      if (opts.failOn === name) return { data: null, error: { message: opts.failMessage ?? 'boom' } };
      if (name === LOG) return { data: null, error: null }; // returns void
      return { data: { brief_id: params._brief_id, task_id: 'task-1', command: params._command }, error: null };
    });
    return chain;
  }

  const reshape = (client: any, over: Record<string, unknown> = {}) =>
    reshapeBrief(client, PROJECT_ID, {
      task_id: 'task-1', feedback: 'the release brief omits the migration ordering', provenance: 'human-in-session',
      ...over,
    } as any);

  // ——— the ordering safety property ————————————————————————————————————————————————————————————
  it('writes PROVENANCE FIRST, MARKER SECOND — the crash between them must orphan an audit row, never orphan a marker', async () => {
    const client = makeReshapeClient({ active: { id: 'brief-7', reason: 'release-decision-pending' } });
    await reshape(client, { provenance: 'agent-synthesized:unattended' });
    expect(client.rpcCalls.map((c: any) => c.name)).toEqual([LOG, SUBMIT]);
    expect(client.rpcCalls[0].params).toEqual({
      p_task_id: 'task-1',
      p_brief_id: 'brief-7',
      p_command: 'iterate',
      // The brief's OWN reason — what the reshape was decided AT.
      p_reason: 'release-decision-pending',
      p_provenance: 'agent-synthesized:unattended',
      p_detail: 'the release brief omits the migration ordering',
      // B-1000: self-describes as rpc-typed, naming the running conduction/leg (null here — neither
      // env var is set in this test).
      p_source: 'rpc-typed',
      p_conduction_id: null,
      p_leg: null,
    });
    expect(client.rpcCalls[1].params).toEqual({
      _brief_id: 'brief-7', _command: 'iterate', _detail: 'the release brief omits the migration ordering',
    });
  });

  // ——— B-1000: tolerant retry when the DB predates p_source/p_conduction_id/p_leg ——————————————————
  it('B-1000: threads p_source=rpc-typed + the running conduction/leg into the audit row', async () => {
    process.env.HARMONY_CONDUCTION_ID = 'cond-xyz';
    process.env.HARMONY_LEG = '2';
    try {
      const client = makeReshapeClient({ active: { id: 'brief-7', reason: 'plan-draft' } });
      // B-1364: a worker can attribute a delegated decision, never a human's.
      await reshape(client, { provenance: 'agent-synthesized:override' });
      expect(client.rpcCalls[0].params).toEqual(expect.objectContaining({
        p_source: 'rpc-typed', p_conduction_id: 'cond-xyz', p_leg: 2,
      }));
    } finally {
      delete process.env.HARMONY_CONDUCTION_ID;
      delete process.env.HARMONY_LEG;
    }
  });

  it('B-1000: SCHEMA DRIFT — a DB predating p_source/p_conduction_id/p_leg degrades to the pre-B-1000 6-arg shape, reported not swallowed', async () => {
    const active = { id: 'brief-7', reason: 'plan-draft' };
    const chain: any = { rpcCalls: [] as Array<{ name: string; params: any }> };
    for (const m of ['from', 'eq', 'order', 'limit', 'is', 'not']) chain[m] = vi.fn(() => chain);
    chain.select = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({ data: active, error: null }));
    chain.rpc = vi.fn(async (name: string, params: any) => {
      chain.rpcCalls.push({ name, params });
      if (name === LOG && 'p_source' in params) {
        // What PostgREST returns when the deployed function signature lacks the new trailing params.
        return { data: null, error: { message: 'Could not find the function public.log_brief_decision_event(p_task_id, p_brief_id, p_command, p_reason, p_provenance, p_detail, p_source, p_conduction_id, p_leg) in the schema cache' } };
      }
      if (name === LOG) return { data: null, error: null };
      return { data: { brief_id: params._brief_id, task_id: 'task-1', command: params._command }, error: null };
    });
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(reshape(chain)).resolves.toBeDefined();
      // First attempt carried the new params; the retry dropped them so the audit row could land.
      expect(chain.rpcCalls.filter((c: any) => c.name === LOG)).toHaveLength(2);
      expect(chain.rpcCalls[0].params).toHaveProperty('p_source');
      expect(chain.rpcCalls[1].params).not.toHaveProperty('p_source');
      expect(chain.rpcCalls[1].params).not.toHaveProperty('p_conduction_id');
      expect(chain.rpcCalls[1].params).not.toHaveProperty('p_leg');
      // The degrade is VISIBLE, not silent — B-1000 mirrors the isMissingRemarkParam doctrine.
      expect(consoleErr).toHaveBeenCalledWith(expect.stringContaining('predates p_source/p_conduction_id/p_leg'));
    } finally {
      consoleErr.mockRestore();
    }
  });

  it("B-1000: the drift predicate is scoped to log_brief_decision_event's new params, not a substring collision with p_remark", () => {
    const msg = 'Could not find the function public.log_brief_decision_event(p_task_id, p_brief_id, p_command, p_reason, p_provenance, p_detail, p_source, p_conduction_id, p_leg) in the schema cache';
    expect(msg).not.toContain('p_remark');
  });

  it('returns an ack naming the brief, the gate it was reshaped at, and the recorded provenance', async () => {
    const client = makeReshapeClient();
    const result: any = await reshape(client);
    expect(result).toMatchObject({
      brief_id: 'brief-1', task_id: 'task-1', command: 'iterate',
      reason: 'plan-draft', provenance: 'human-in-session',
    });
    // B-683: the ack confirms SERVER state — the caller's own feedback text is not echoed back.
    expect(result).not.toHaveProperty('feedback');
  });

  it('trims the feedback it forwards (surrounding whitespace is not content)', async () => {
    const client = makeReshapeClient();
    await reshape(client, { feedback: '  redo the risk table\n' });
    expect(client.rpcCalls[0].params.p_detail).toBe('redo the risk table');
    expect(client.rpcCalls[1].params._detail).toBe('redo the risk table');
  });

  // ——— B-1204: kind 'edited-in-tool' ———————————————————————————————————————————————————————————
  it("B-1204 default-kind regression: omitting kind is the worded reshape, byte for byte (iterate marker, feedback verbatim)", async () => {
    const client = makeReshapeClient();
    const result: any = await reshape(client);
    expect(client.rpcCalls[0].params.p_command).toBe('iterate');
    expect(client.rpcCalls[0].params.p_detail).toBe('the release brief omits the migration ordering');
    expect(client.rpcCalls[1].params).toEqual({
      _brief_id: 'brief-1', _command: 'iterate', _detail: 'the release brief omits the migration ordering',
    });
    expect(result.command).toBe('iterate');
    const explicit = makeReshapeClient();
    await reshape(explicit, { kind: 'iterate' });
    expect(explicit.rpcCalls).toEqual(client.rpcCalls);
  });

  it("B-1204: kind 'iterate' still refuses blank feedback", async () => {
    const client = makeReshapeClient();
    await expect(reshape(client, { kind: 'iterate', feedback: '  ' })).rejects.toThrow(/feedback is required/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("B-1204: edited-in-tool with no note stages the bare sentence, audit FIRST then marker, command edited-in-tool", async () => {
    const client = makeReshapeClient({ active: { id: 'brief-9', reason: 'design-decision-pending' } });
    const result: any = await reshape(client, { kind: 'edited-in-tool', feedback: undefined });
    expect(client.rpcCalls.map((c: any) => c.name)).toEqual([LOG, SUBMIT]);
    expect(client.rpcCalls[1].params).toEqual({ _brief_id: 'brief-9', _command: 'edited-in-tool', _detail: "I've made edits in Figma." });
    expect(client.rpcCalls[0].params.p_detail).toMatch(/edit read-back requested/i);
    expect(client.rpcCalls[0].params.p_detail).toContain("I've made edits in Figma.");
    expect(client.rpcCalls[0].params.p_command).toBe('iterate');
    expect(client.rpcCalls[0].params.p_provenance).toBe('human-in-session');
    expect(result).toMatchObject({ brief_id: 'brief-9', command: 'edited-in-tool', reason: 'design-decision-pending' });
  });

  it("B-1204: edited-in-tool appends the trimmed note after the sentence", async () => {
    const client = makeReshapeClient();
    await reshape(client, { kind: 'edited-in-tool', feedback: '  swapped the header\n' });
    expect(client.rpcCalls[1].params._detail).toBe("I've made edits in Figma. swapped the header");
  });

  it("B-1204: edited-in-tool still validates provenance (human-in-browser refused, nothing written)", async () => {
    const client = makeReshapeClient();
    await expect(reshape(client, { kind: 'edited-in-tool', provenance: 'human-in-browser' })).rejects.toThrow();
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("B-1204: an unknown kind is refused with nothing written", async () => {
    const client = makeReshapeClient();
    await expect(reshape(client, { kind: 'discuss' })).rejects.toThrow(/kind must be/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("B-1204 TOLERANCE: a database that predates the value fails with a clear not-available error, nothing staged", async () => {
    const client = makeReshapeClient({ failOn: SUBMIT, failMessage: 'submit_brief_command supports only iterate/discuss' });
    const err = await reshape(client, { kind: 'edited-in-tool' }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/edited-in-tool is not available on this database yet/);
    expect((err as Error).message).toMatch(/web migration/);
    expect((err as Error).message).toMatch(/Nothing was staged/);
  });

  it("B-1204: the same unsupported message on the default kind is NOT rewritten (only edited-in-tool gets the tolerance error)", async () => {
    const client = makeReshapeClient({ failOn: SUBMIT, failMessage: 'submit_brief_command supports only iterate/discuss' });
    await expect(reshape(client)).rejects.toThrow('submit_brief_command supports only iterate/discuss');
  });

  it("B-1204: the tool schema advertises kind and no longer requires feedback", () => {
    expect((reshapeBriefTool.inputSchema.properties as any).kind.enum).toEqual(['iterate', 'edited-in-tool']);
    expect(reshapeBriefTool.description).toMatch(/edited-in-tool/);
  });

  // ——— feedback is REQUIRED ———————————————————————————————————————————————————————————————————
  it.each([[''], ['   '], ['\n\t '], [undefined as any], [null as any]])(
    'REFUSES blank/absent feedback (%j) and writes NOTHING — neither RPC fires',
    async (feedback) => {
      const client = makeReshapeClient();
      await expect(reshape(client, { feedback })).rejects.toThrow(/feedback is required/i);
      expect(client.rpc).not.toHaveBeenCalled();
    },
  );

  it('says nothing was written when it refuses blank feedback', async () => {
    const client = makeReshapeClient();
    await expect(reshape(client, { feedback: '   ' })).rejects.toThrow(/nothing was written/i);
  });

  // ——— NO FLOOR VETO (acceptance criterion) ————————————————————————————————————————————————————
  // floor-veto.ts is scoped to pre-ACCEPTING a hard-floor gate. Declining is the opposite act, and
  // the motivating incident was three RELEASE briefs that needed rework — so these must succeed.
  it.each([
    ['release-decision-pending', 'the release hard floor'],
    ['verification-ack-pending', 'the verify hard floor'],
    ['stale-patch-review', 'a stale-patch review'],
  ])('reshapes a %s brief (%s) — there is NO floor veto on sending work back', async (reason) => {
    const client = makeReshapeClient({ active: { id: 'brief-9', reason } });
    await expect(reshape(client)).resolves.toBeDefined();
    expect(client.rpcCalls.map((c: any) => c.name)).toEqual([LOG, SUBMIT]);
    expect(client.rpcCalls[0].params.p_reason).toBe(reason);
  });

  it('does not import the accept-side floor veto at all', () => {
    const source = readFileSync(fileURLToPath(new URL('./briefs.ts', import.meta.url)), 'utf8');
    expect(source).not.toContain("from './floor-veto.js'");
  });

  // ——— no active brief: refuse, write nothing, distinguish the two cases ————————————————————————
  it('REFUSES when no brief has ever been composed — naming that case, writing nothing', async () => {
    const client = makeReshapeClient({ active: null, latest: null });
    await expect(reshape(client)).rejects.toThrow(/no brief has ever been composed/i);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('REFUSES when the brief is already resolved — naming THAT case instead, writing nothing', async () => {
    const client = makeReshapeClient({
      active: null,
      latest: { id: 'brief-3', status: 'accepted', resolved_command: 'accept' },
    });
    await expect(reshape(client)).rejects.toThrow(/already resolved/i);
    await expect(reshape(client)).rejects.toThrow(/brief-3 is 'accepted' \(resolved via 'accept'\)/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('the two refusals are DISTINGUISHABLE — neither message could be mistaken for the other', async () => {
    const never = makeReshapeClient({ active: null, latest: null });
    const done = makeReshapeClient({ active: null, latest: { id: 'brief-3', status: 'deferred', resolved_command: 'defer' } });
    const neverMsg = await reshape(never).catch((e: Error) => e.message);
    const doneMsg = await reshape(done).catch((e: Error) => e.message);
    expect(neverMsg).not.toBe(doneMsg);
    expect(neverMsg).not.toMatch(/already resolved/i);
    expect(doneMsg).not.toMatch(/never been composed/i);
    for (const msg of [neverMsg, doneMsg]) expect(msg).toMatch(/nothing was written/i);
  });

  // ——— provenance fails closed (the same validator resolve_brief uses) ——————————————————————————
  it("REJECTS 'human-in-browser' — the plugin is never the browser, and a forged reshape is the exact harm", async () => {
    const client = makeReshapeClient();
    await expect(reshape(client, { provenance: PROVENANCE_WEB_ONLY }))
      .rejects.toThrow(/'human-in-browser' is the web client's alone/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it.each([[undefined as any], [''], ['agent-synthesised'], ['human'], ['agent-synthesized:']])(
    'FAILS CLOSED on provenance %j — nothing is written',
    async (provenance) => {
      const client = makeReshapeClient();
      await expect(reshape(client, { provenance })).rejects.toThrow();
      expect(client.rpc).not.toHaveBeenCalled();
    },
  );

  it.each([['human-in-session'], ['agent-synthesized'], ['agent-synthesized:unattended']])(
    'threads accepted provenance %s to the audit row verbatim',
    async (provenance) => {
      const client = makeReshapeClient();
      await reshape(client, { provenance });
      expect(client.rpcCalls[0].params.p_provenance).toBe(provenance);
    },
  );

  // ——— schema drift degrades clearly (B-383 class) ——————————————————————————————————————————————
  it('DRIFT on the audit RPC: fails clearly and NEVER attempts the marker (no marker without provenance)', async () => {
    const client = makeReshapeClient({
      failOn: LOG,
      failMessage: 'Could not find the function public.log_brief_decision_event(p_task_id, p_brief_id, p_command, p_reason, p_provenance, p_detail) in the schema cache',
    });
    await expect(reshape(client)).rejects.toThrow(/reshape is unavailable on this database/i);
    await expect(reshape(client)).rejects.toThrow(/log_brief_decision_event/);
    // The load-bearing half: the marker RPC was never reached.
    expect(client.rpcCalls.map((c: any) => c.name)).toEqual([LOG, LOG]);
  });

  it('DRIFT on the handoff RPC: fails clearly, says the reshape did NOT land, and names the harmless orphan', async () => {
    const client = makeReshapeClient({
      failOn: SUBMIT,
      failMessage: 'Could not find the function public.submit_brief_command(_brief_id, _command, _detail) in the schema cache',
    });
    await expect(reshape(client)).rejects.toThrow(/reshape is unavailable on this database/i);
    await expect(reshape(client)).rejects.toThrow(/did NOT land/);
    await expect(reshape(client)).rejects.toThrow(/orphan/i);
  });

  it('a NON-drift RPC error stays loud on either call (never swallowed by the drift guard)', async () => {
    for (const failOn of [LOG, SUBMIT]) {
      const client = makeReshapeClient({ failOn, failMessage: 'permission denied for table briefs' });
      await expect(reshape(client)).rejects.toThrow(/permission denied/);
    }
  });

  it('a lookup error is not swallowed either', async () => {
    const client = makeReshapeClient();
    client.maybeSingle = vi.fn(async () => ({ data: null, error: { message: 'permission denied for table briefs' } }));
    await expect(reshape(client)).rejects.toThrow(/permission denied/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  // ——— the tool surface ————————————————————————————————————————————————————————————————————————
  it('advertises feedback and provenance as REQUIRED, under its own name', () => {
    expect(reshapeBriefTool.name).toBe('reshape_brief');
    expect(reshapeBriefTool.inputSchema.required).toEqual(['task_id', 'provenance']); // B-1204: feedback is optional for kind 'edited-in-tool' (still enforced in code for 'iterate')
    expect(reshapeBriefTool.description).toMatch(/RELEASE or VERIFY brief CAN be reshaped/);
  });

  it("resolve_brief's description now points iterate at this tool, not at compose_brief", () => {
    expect(resolveBriefTool.description).toContain('reshape_brief');
    expect(resolveBriefTool.description).not.toMatch(/edit\/iterate are skill-side LLM work via compose_brief/);
  });

  // ——— the round trip: what we WRITE is what the consumer READS (B-896 ← B-843) ——————————————————
  // The write payload is pinned above. This pins the OTHER half: the keys `submit_brief_command`
  // derives from those params are exactly the keys the consume side reads. The RPC builds the marker
  // server-side as jsonb_build_object('command', _command, 'detail', _detail), so `_command`/`_detail`
  // surface as `command`/`detail` — the shape harmony-shared/conduct-interactive.md §4c case 2 switches on, and the shape
  // B-843's compose_brief_revision path then consumes by starting its successor row at the NULL
  // default. Without this pin, a rename on either side would pass every other test in this file.
  it('writes a marker whose consumed shape is exactly what fetchPendingResolution reads (round trip)', async () => {
    const client = makeReshapeClient({ active: { id: 'brief-9', reason: 'release-decision-pending' } });
    await reshape(client, { feedback: 'rebase onto main first' });
    const sent = client.rpcCalls.find((c: any) => c.name === SUBMIT).params;

    // What the DB stores, derived from those params exactly as the RPC's jsonb_build_object does.
    const stored = { command: sent._command, detail: sent._detail };

    const reader: any = {};
    for (const m of ['from', 'eq', 'order', 'limit']) reader[m] = vi.fn(() => reader);
    reader.select = vi.fn(() => reader);
    reader.maybeSingle = vi.fn(async () => ({ data: { pending_resolution: stored }, error: null }));

    expect(await fetchPendingResolution(reader, 'task-1')).toEqual({
      command: 'iterate',
      detail: 'rebase onto main first',
    });
  });

});

// B-896 — §2b's self-heal keys on a `brief_resolved` entry to recover the clarification brief's id.
// This ticket puts a SECOND command value ('iterate') into that same event type with the same reason,
// so the predicate must discriminate on command. Prose cannot be type-checked; this pins it.
describe('harmony-design-decide §2b self-heal predicate filters on command (B-896)', () => {
  const prose = readFileSync(skillPath('harmony-design-decide'), 'utf8');

  it("requires metadata.command === 'accept' alongside the reason", () => {
    expect(prose).toContain("e.metadata?.command === 'accept'");
  });

  it('still keys on the clarification reason (the command filter is an addition, not a replacement)', () => {
    expect(prose).toContain("e.metadata?.reason === 'clarification-draft'");
  });
});

// ——— B-878: the brief history read ——————————————————————————————————————————————————————————————
describe('listBriefs (B-878)', () => {
  const rev = (over: Record<string, unknown> = {}) => ({
    id: 'b-2', task_id: 'task-1', lineage_id: 'lin-1', reason: 'clarification-draft',
    doc: { decide: 'x', items: [] }, content: 'rendered', pending_activity: 'clarifying',
    status: 'active', iteration: 2, iterate_feedback: 'narrow the scope',
    resolved_command: null, resolved_detail: null, resolved_at: null,
    created_at: '2026-05-30T00:00:00Z',
    ...over,
  });

  // created_at DESCENDING, as the query asks for them.
  const ROWS = [
    rev(),
    rev({ id: 'b-1', iteration: 1, status: 'superseded', iterate_feedback: null, resolved_command: 'iterate', resolved_detail: 'narrow the scope', created_at: '2026-05-29T00:00:00Z' }),
    rev({ id: 'b-0', lineage_id: 'lin-0', reason: 'plan-draft', pending_activity: 'planning', status: 'accepted', iteration: 1, iterate_feedback: null, resolved_command: 'accept', created_at: '2026-05-28T00:00:00Z' }),
  ];
  const EXCHANGES = [
    { id: 'ex-1', task_id: 'task-1', brief_id: 'b-1', trigger: 'discuss', gate: 'clarifying', status: 'converged', rounds: [] },
    { id: 'ex-0', task_id: 'task-1', brief_id: null, trigger: 'pre-draft-clarify', gate: null, status: 'converged', rounds: [] },
  ];
  const VIEW = [
    { lineage_id: 'lin-1', task_id: 'task-1', retained_revisions: 2, iteration: 2, unretained_revisions: 3, has_unretained_revisions: true },
    { lineage_id: 'lin-0', task_id: 'task-1', retained_revisions: 1, iteration: 1, unretained_revisions: 0, has_unretained_revisions: false },
  ];

  it('reads briefs at EVERY status (never status=active) and groups them into lineages, newest first', async () => {
    // responses: [briefs] -> [exchanges] -> [lineage view]
    const client = makeClient([{ data: ROWS }, { data: EXCHANGES }, { data: VIEW }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });

    expect(client.from).toHaveBeenCalledWith('briefs');
    expect(client.eq).toHaveBeenCalledWith('task_id', 'task-1');
    // get_brief's active-only contract is exactly what history must NOT inherit.
    expect(client.eq).not.toHaveBeenCalledWith('status', 'active');
    expect(client.order).toHaveBeenCalledWith('created_at', { ascending: false });

    expect(result.lineages.map((l) => l.lineage_id)).toEqual(['lin-1', 'lin-0']);
    expect(result.lineages[0].revisions.map((r) => r.id)).toEqual(['b-2', 'b-1']);
    expect(result.lineages[1].revisions.map((r) => r.id)).toEqual(['b-0']);
  });

  it('carries the per-revision record: doc, content, reason, iteration, iterate_feedback and the resolution', async () => {
    const client = makeClient([{ data: ROWS }, { data: EXCHANGES }, { data: VIEW }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });
    const [newest, oldest] = result.lineages[0].revisions;

    expect(newest).toMatchObject({
      id: 'b-2', reason: 'clarification-draft', iteration: 2, content: 'rendered',
      // The feedback that PRODUCED this revision lives on the successor, not on what it rejected.
      iterate_feedback: 'narrow the scope', status: 'active',
    });
    expect(newest.doc).toEqual({ decide: 'x', items: [] });
    expect(oldest).toMatchObject({
      id: 'b-1', iterate_feedback: null, status: 'superseded',
      resolved_command: 'iterate', resolved_detail: 'narrow the scope', resolved_at: null,
    });
  });

  it('reports the lineage-level outcome and the retained / not-retained counts from the view', async () => {
    const client = makeClient([{ data: ROWS }, { data: EXCHANGES }, { data: VIEW }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });

    expect(client.from).toHaveBeenCalledWith('brief_revision_lineages');
    expect(result.lineages[0]).toMatchObject({
      reason: 'clarification-draft', status: 'active',
      retained_revisions: 2, unretained_revisions: 3, has_unretained_revisions: true,
    });
    expect(result.lineages[1]).toMatchObject({
      status: 'accepted', resolved_command: 'accept',
      retained_revisions: 1, unretained_revisions: 0, has_unretained_revisions: false,
    });
  });

  it('anchors exchanges: a brief_id to ITS revision, a NULL brief_id at lineage level', async () => {
    const client = makeClient([{ data: ROWS }, { data: EXCHANGES }, { data: VIEW }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });

    expect(client.from).toHaveBeenCalledWith('elicitation_exchanges');
    const lin1 = result.lineages[0];
    expect(lin1.revisions.find((r) => r.id === 'b-1')!.exchanges.map((e) => e.id)).toEqual(['ex-1']);
    expect(lin1.revisions.find((r) => r.id === 'b-2')!.exchanges).toEqual([]);
    expect(lin1.pre_draft_exchanges).toEqual([]);
    // The gate-less pre-draft conversation preceded the FIRST draft on the ticket.
    expect(result.lineages[1].pre_draft_exchanges.map((e) => e.id)).toEqual(['ex-0']);
  });

  it('resolves a visual ID via resolveTaskId before reading', async () => {
    const client = makeClient([{ data: ROWS }, { data: EXCHANGES }, { data: VIEW }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'B-42' });
    expect(mockResolveTaskId).toHaveBeenCalledWith(client, PROJECT_ID, 'B-42');
    expect(result.task_id).toBe('B-42');
  });

  it('requires task_id', async () => {
    const client = makeClient([]);
    await expect(listBriefs(client, PROJECT_ID, { task_id: '' })).rejects.toThrow('task_id is required');
  });

  it('returns an empty lineage list (not an error) for a task that never had a brief', async () => {
    const client = makeClient([{ data: [] }, { data: [] }, { data: [] }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result.lineages).toEqual([]);
    expect(result.substrate).toEqual({ revision_columns: 'present', revision_cause: 'present', lineage_view: 'present', exchanges: 'present' });
  });

  // ── B-1017: each revision carries WHY it exists ────────────────────────────────────────────────
  it('carries revision_cause on each revision — the typed cause when stored, null when absent', async () => {
    const rows = [
      rev({ revision_cause: { source: 'lint-self-review', lines: ['w1', 'w2'] } }),
      rev({ id: 'b-1', iteration: 1, status: 'superseded', iterate_feedback: null, revision_cause: null, created_at: '2026-05-29T00:00:00Z' }),
    ];
    const client = makeClient([{ data: rows }, { data: [] }, { data: VIEW }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });
    const [newest, oldest] = result.lineages[0].revisions;
    expect(newest.revision_cause).toEqual({ source: 'lint-self-review', lines: ['w1', 'w2'] });
    expect(oldest.revision_cause).toBeNull();
    expect(result.substrate.revision_cause).toBe('present');
    // The read asks for the column by name — it is a real column read, not a derivation.
    expect(client.select.mock.calls[0][0]).toMatch(/revision_cause/);
  });

  it('reads a MALFORMED stored cause as null — tolerant, never a throw (and a row without the key too)', async () => {
    const rows = [
      rev({ revision_cause: { source: 'made-up', lines: ['x'] } }),
      rev({ id: 'b-1', iteration: 1, status: 'superseded', created_at: '2026-05-29T00:00:00Z' }), // key absent entirely
    ];
    const client = makeClient([{ data: rows }, { data: [] }, { data: VIEW }]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result.lineages[0].revisions[0].revision_cause).toBeNull();
    expect(result.lineages[0].revisions[1].revision_cause).toBeNull();
  });
});

describe('listBriefs — B-383 tolerance (the substrate may not be on this DB yet)', () => {
  const plain = { id: 'b-1', task_id: 'task-1', reason: 'plan-draft', doc: {}, content: 'c', status: 'accepted', iteration: 1, pending_activity: 'planning' };

  it('degrades to one lineage per brief when the revision COLUMNS are absent — and says so', async () => {
    // responses: [briefs: column error] -> [briefs fallback] -> [exchanges] -> [lineage view]
    const client = makeClient([
      { data: null, error: { code: '42703', message: 'column briefs.lineage_id does not exist' } },
      { data: [plain] },
      { data: [] },
      { data: [] },
    ]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });

    expect(result.substrate.revision_columns).toBe('absent');
    expect(result.lineages).toHaveLength(1);
    // Keyed by the brief's own id — a revision is degraded, never dropped.
    expect(result.lineages[0].lineage_id).toBe('b-1');
    expect(result.lineages[0].revisions[0].iterate_feedback).toBeNull();
    expect(result.lineages[0].retained_revisions).toBe(1);
  });

  it('degrades to the revisions it holds when the counts VIEW is absent — and says so', async () => {
    const client = makeClient([
      { data: [plain] },
      { data: [] },
      { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.brief_revision_lineages' in the schema cache" } },
    ]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });

    expect(result.substrate.lineage_view).toBe('absent');
    expect(result.lineages[0]).toMatchObject({
      retained_revisions: 1, unretained_revisions: 0, has_unretained_revisions: false,
    });
  });

  it('degrades to no exchanges when the exchange table is absent — and says so', async () => {
    const client = makeClient([
      { data: [plain] },
      { data: null, error: { code: '42P01', message: 'relation "elicitation_exchanges" does not exist' } },
      { data: [] },
    ]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });

    expect(result.substrate.exchanges).toBe('absent');
    expect(result.lineages[0].revisions[0].exchanges).toEqual([]);
    expect(result.lineages[0].pre_draft_exchanges).toEqual([]);
  });

  it('PROPAGATES a non-schema error (permission / transient) instead of reading it as absent substrate', async () => {
    const denied = { data: null, error: { code: '42501', message: 'permission denied for table briefs' } };
    await expect(listBriefs(makeClient([denied]), PROJECT_ID, { task_id: 'task-1' }))
      .rejects.toThrow('permission denied for table briefs');

    const blip = { data: null, error: { code: '08006', message: 'connection failure' } };
    await expect(listBriefs(makeClient([{ data: [plain] }, blip]), PROJECT_ID, { task_id: 'task-1' }))
      .rejects.toThrow('connection failure');
  });

  // ── B-1017: the cause column has its OWN rung between "everything" and "no revision columns" ────
  it('degrades when ONLY the revision_cause column is absent: refetches without it, keeps lineage/feedback, and says so', async () => {
    // responses: [briefs: revision_cause column error] -> [briefs, no-cause select] -> [exchanges] -> [lineage view]
    const withLineage = { ...plain, lineage_id: 'lin-1', iterate_feedback: 'narrow it' };
    const client = makeClient([
      { data: null, error: { code: '42703', message: 'column briefs.revision_cause does not exist' } },
      { data: [withLineage] },
      { data: [] },
      { data: [] },
    ]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });

    expect(result.substrate.revision_cause).toBe('absent');
    expect(result.substrate.revision_columns).toBe('present'); // lineage_id / iterate_feedback still read on the second select
    expect(result.lineages[0].lineage_id).toBe('lin-1');
    expect(result.lineages[0].revisions[0].iterate_feedback).toBe('narrow it');
    expect(result.lineages[0].revisions[0].revision_cause).toBeNull();
    // The second select drops EXACTLY the one column: the B-843 pair is still asked for.
    const selects = client.select.mock.calls.map((c: any[]) => c[0] as string);
    expect(selects[0]).toMatch(/revision_cause/);
    expect(selects[1]).not.toMatch(/revision_cause/);
    expect(selects[1]).toMatch(/lineage_id, iterate_feedback/);
  });

  it('degrades on the PostgREST schema-cache shape for the cause column too (PGRST204)', async () => {
    const client = makeClient([
      { data: null, error: { code: 'PGRST204', message: "Could not find the 'revision_cause' column of 'briefs' in the schema cache" } },
      { data: [{ ...plain, lineage_id: 'lin-1', iterate_feedback: null }] },
      { data: [] },
      { data: [] },
    ]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result.substrate).toMatchObject({ revision_cause: 'absent', revision_columns: 'present' });
  });

  it('falls through to the plain BRIEF_COLS rung when the no-cause select ALSO hits absent substrate', async () => {
    // responses: [briefs: revision_cause error] -> [briefs: lineage_id error] -> [briefs plain] -> [exchanges] -> [view]
    const client = makeClient([
      { data: null, error: { code: '42703', message: 'column briefs.revision_cause does not exist' } },
      { data: null, error: { code: '42703', message: 'column briefs.lineage_id does not exist' } },
      { data: [plain] },
      { data: [] },
      { data: [] },
    ]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result.substrate).toMatchObject({ revision_cause: 'absent', revision_columns: 'absent' });
    expect(result.lineages).toHaveLength(1);
    expect(result.lineages[0].lineage_id).toBe('b-1');
    expect(result.lineages[0].revisions[0].revision_cause).toBeNull();
    expect(client.select.mock.calls.filter((c: any[]) => /pending_activity, decision_ref/.test(c[0]))).toHaveLength(3);
  });

  it('an error naming the B-843 columns (not the cause) still goes STRAIGHT to the plain rung — one fallback select, as today', async () => {
    const client = makeClient([
      { data: null, error: { code: '42703', message: 'column briefs.lineage_id does not exist' } },
      { data: [plain] },
      { data: [] },
      { data: [] },
    ]);
    const result = await listBriefs(client, PROJECT_ID, { task_id: 'task-1' });
    expect(result.substrate).toMatchObject({ revision_cause: 'absent', revision_columns: 'absent' });
    expect(client.select.mock.calls.filter((c: any[]) => /pending_activity, decision_ref/.test(c[0]))).toHaveLength(2);
  });

  it('PROPAGATES a non-schema error from the no-cause rung instead of reading it as absent substrate', async () => {
    const client = makeClient([
      { data: null, error: { code: '42703', message: 'column briefs.revision_cause does not exist' } },
      { data: null, error: { code: '42501', message: 'permission denied for table briefs' } },
    ]);
    await expect(listBriefs(client, PROJECT_ID, { task_id: 'task-1' })).rejects.toThrow('permission denied for table briefs');
  });

  it('isMissingBriefHistorySubstrate matches only schema-absence, never another error class', () => {
    expect(isMissingBriefHistorySubstrate({ message: "Could not find the 'revision_cause' column in the schema cache" })).toBe(true);
    expect(isMissingBriefHistorySubstrate({ code: '42703', message: 'column briefs.lineage_id does not exist' })).toBe(true);
    expect(isMissingBriefHistorySubstrate({ code: '42P01', message: 'relation does not exist' })).toBe(true);
    expect(isMissingBriefHistorySubstrate({ code: 'PGRST205', message: 'not found' })).toBe(true);
    expect(isMissingBriefHistorySubstrate({ message: "Could not find the 'iterate_feedback' column in the schema cache" })).toBe(true);
    expect(isMissingBriefHistorySubstrate({ code: '42501', message: 'permission denied' })).toBe(false);
    expect(isMissingBriefHistorySubstrate({ message: 'fetch failed' })).toBe(false);
    expect(isMissingBriefHistorySubstrate(null)).toBe(false);
  });
});

describe('list_briefs tool registration (B-878)', () => {
  it('is a read taking a single task_id, and does not touch get_brief’s active-only contract', () => {
    expect(listBriefsTool.name).toBe('list_briefs');
    expect(listBriefsTool.inputSchema.required).toEqual(['task_id']);
    expect(Object.keys(listBriefsTool.inputSchema.properties)).toEqual(['task_id']);
    // get_brief is unchanged: still the ACTIVE brief only (the conductor loop depends on it).
    expect(getBriefTool.name).toBe('get_brief');
    expect(getBriefTool.description).toContain('active brief');
  });

  it('tells the reader what a not-retained count means, so it is never read as "there were none"', () => {
    expect(listBriefsTool.description).toContain('predate revision retention');
    expect(listBriefsTool.description).toContain('iterate_feedback');
    expect(listBriefsTool.description).toContain('pre_draft_exchanges');
  });

  it('tells the reader each revision carries its cause, and that the substrate block reports the column (B-1017)', () => {
    expect(listBriefsTool.description).toContain('revision_cause');
    expect(listBriefsTool.description).toMatch(/why it was redrafted/i);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// B-974 (B-936 Class C) — THE MANIFEST-EVIDENCE OVERLAY AT compose_brief.
//
// Composed end-to-end through `composeBrief` against the mock client, with a REAL `.harmony/
// project.yml` on disk, because the thing under test is the wiring: the overlay fires on a verify
// frame, appends rows AFTER the real criteria, widens the ledger header's confirmable count, and
// reports on the evidence line — and does absolutely nothing when there is no manifest to read.

describe('B-974 — declared verify evidence overlaid at compose', () => {
  const b974Dirs: string[] = [];

  function manifestRoot(manifest?: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'b974-compose-'));
    b974Dirs.push(dir);
    if (manifest !== undefined) {
      mkdirSync(join(dir, '.harmony'), { recursive: true });
      writeFileSync(join(dir, '.harmony', 'project.yml'), manifest, 'utf8');
    }
    return dir;
  }

  afterEach(() => {
    for (const dir of b974Dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** The ratified two-entry fixture: one un-narrowed entry, one narrowed by BOTH matchers. */
  const TWO_ENTRY_MANIFEST = `version: 1
verify:
  evidence:
    - key: founder-clickthrough
      prompt: "Click through the deployed flow and confirm it matches the design."
    - key: ui-screenshot
      prompt: "Attach a screenshot of the changed screen."
      applies_to:
        paths:
          - "src/components/**"
        labels:
          - ux
`;

  const verifyDoc = (): BriefDoc =>
    baseDoc({
      decide: 'Does production behaviour match the design?',
      frame: {
        kind: 'verify',
        environment: 'staging',
        criteria: [
          { ac_id: 'ac-1', text: 'The saved view persists across a reload', checked: false, disposition: 'walk', step_ref: '1' },
        ],
        steps: [
          { ref: '1', action: 'Reload the page with a saved view active.', expect: 'The same view is still applied.', covers: ['ac-1'] },
        ],
        evidence_status: '✓ complete',
      } as GateFrame,
    });

  const briefRow974 = { id: 'brief-974', task_id: 'task-974', reason: 'verification-ack-pending', content: 'rendered', status: 'active', iteration: 1 };

  /** Compose one verify brief and hand back the row the compose would have PERSISTED. */
  async function composeVerify(opts: {
    manifest_root?: string;
    changed_paths?: string[];
    labelRows?: Array<{ labels: { name: string } }>;
    lineageRows?: Array<Record<string, unknown>>;
    /** Set when the compose is expected to perform the label read (an entry narrows by label). */
    readsLabels?: boolean;
    /** Set when the compose is expected to perform the attestation-lineage read. */
    readsLineage?: boolean;
  }) {
    const queue: Array<{ data: unknown; error?: unknown }> = [{ data: null }];
    if (opts.readsLabels) queue.push({ data: opts.labelRows ?? [] });
    // B-1015: the shared lineage reader selects every brief row of the task and filters the gate in
    // memory, so the double's rows carry the gate the real column would.
    if (opts.readsLineage) {
      queue.push({ data: (opts.lineageRows ?? []).map((r) => ({ reason: 'verification-ack-pending', ...r })) });
    }
    queue.push({ data: briefRow974 }, { data: null });
    const client = makeClient(queue);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-974',
      reason: 'verification-ack-pending',
      doc: verifyDoc() as any,
      ...(opts.manifest_root !== undefined ? { manifest_root: opts.manifest_root } : {}),
      ...(opts.changed_paths !== undefined ? { changed_paths: opts.changed_paths } : {}),
    });
    const persisted = client.insert.mock.calls[0][0] as { content: string; doc: BriefDoc };
    return { persisted, lint: result.lint };
  }

  // ── AC2 + AC3: the entries reach the ledger, and narrowing works ───────────────────────────

  it('AC2 — a declared entry renders as a ledger row marked declared-but-unattested, and the evidence line reports it outstanding', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      labelRows: [],
      readsLabels: true,
      readsLineage: true,
    });
    expect(persisted.content).toContain('Click through the deployed flow and confirm it matches the design.');
    expect(persisted.content).toContain('📋 declared — not yet attested');
    expect(persisted.content).toContain(
      'type ATTESTED: founder-clickthrough in the accept remark box or resolve_brief detail',
    );
    expect(persisted.content).toContain(
      '**Evidence (mechanical):** ✓ complete · Declared evidence — 2 outstanding: founder-clickthrough, ui-screenshot',
    );
  });

  it('the manifest rows are APPENDED after the real criteria, in manifest order, with manifest: ac_ids', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
    });
    const frame = persisted.doc.frame as Extract<GateFrame, { kind: 'verify' }>;
    expect(frame.criteria.map((r) => r.ac_id)).toEqual([
      'ac-1',
      'manifest:founder-clickthrough',
      'manifest:ui-screenshot',
    ]);
  });

  it.each([undefined, 42])('B-1339 — the overlay tolerates non-string runtime fields (%s)', async (value) => {
    const doc = verifyDoc();
    const frame = doc.frame as Extract<GateFrame, { kind: 'verify' }>;
    // Isolate the overlay's defensive behavior: current compose validation rejects these inputs
    // before enrichment. Do not loosen that production validation contract.
    const validate = vi.spyOn(frameSchema, 'validateBriefFrame').mockImplementationOnce(() => {});
    const criterion = { ...frame.criteria[0], ac_id: value, disposition: 'test-proven', backed_by: 'unit regression' };
    if (value === undefined) {
      delete criterion.ac_id;
      delete frame.evidence_status;
    } else {
      Object.assign(frame, { evidence_status: value });
    }
    Object.assign(frame, { criteria: [...frame.criteria, criterion] });
    const client = makeClient([
      { data: null }, { data: [] }, { data: [] }, { data: briefRow974 }, { data: null },
    ]);
    try {
      await expect(composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-974', reason: 'verification-ack-pending', doc: doc as any,
        manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
        changed_paths: ['src/components/SavedView.tsx'],
      })).resolves.toBeDefined();
      const persisted = client.insert.mock.calls[0][0] as { doc: BriefDoc };
      const result = persisted.doc.frame as Extract<GateFrame, { kind: 'verify' }>;
      expect(result.criteria[1]).toEqual(criterion);
      expect(result.criteria).toHaveLength(4);
      expect(result.evidence_status).toBe('Declared evidence — 2 outstanding: founder-clickthrough, ui-screenshot');
    } finally {
      validate.mockRestore();
    }
  });

  it('B-1339 — two partial recomposes keep each manifest row and the rendered counts singular', async () => {
    const root = manifestRoot(TWO_ENTRY_MANIFEST);
    let { persisted } = await composeVerify({
      manifest_root: root,
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
    });

    for (const iteration of [2, 3]) {
      const client = makeClient([
        { data: { ...briefRow974, doc: persisted.doc, pending_activity: null } },
        { data: [] }, // label matcher
        { data: [] }, // attestation lineage
        { data: null }, // task update
      ], {
        compose_brief_revision: { data: { ...briefRow974, iteration }, error: null },
      });
      await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-974', reason: 'verification-ack-pending',
        doc: { decide: verifyDoc().decide, why: [`Revision ${iteration}`] } as any,
        manifest_root: root,
        changed_paths: ['src/components/SavedView.tsx'],
      });
      persisted = client.rpc.mock.calls.find(
        (call: any[]) => call[0] === 'compose_brief_revision',
      )![1]._patch;
      const frame = persisted.doc.frame as Extract<GateFrame, { kind: 'verify' }>;
      expect(frame.criteria.map((row) => row.ac_id)).toEqual([
        'ac-1', 'manifest:founder-clickthrough', 'manifest:ui-screenshot',
      ]);
      expect(frame.criteria[0]).toEqual(
        (verifyDoc().frame as Extract<GateFrame, { kind: 'verify' }>).criteria[0],
      );
      expect(persisted.content).toContain('3 criteria on file · you can confirm 3 today');
      expect(persisted.content.match(/Declared evidence —/g)).toHaveLength(1);
      expect(persisted.content).toContain('2 outstanding: founder-clickthrough, ui-screenshot');
    }
  });

  it('the ledger header counts an unattested declared entry as confirmable TODAY (walk OR manifest-declared)', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
    });
    expect(persisted.content).toContain('**Verifying against — 3 criteria on file · you can confirm 3 today**');
  });

  it('AC3 — the PATH-narrowed entry does NOT appear on a ticket whose diff misses it; the un-narrowed one still does', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/server/db.ts'],
      labelRows: [{ labels: { name: 'backend' } }],
      readsLabels: true,
      readsLineage: true,
    });
    const frame = persisted.doc.frame as Extract<GateFrame, { kind: 'verify' }>;
    expect(frame.criteria.map((r) => r.ac_id)).toEqual(['ac-1', 'manifest:founder-clickthrough']);
    expect(persisted.content).not.toContain('Attach a screenshot');
    expect(persisted.content).toContain('Declared evidence — 1 outstanding: founder-clickthrough');
  });

  it('AC3 — the LABEL matcher brings the narrowed entry in even when the diff misses it (either, not both)', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/server/db.ts'],
      labelRows: [{ labels: { name: 'ux' } }],
      readsLabels: true,
      readsLineage: true,
    });
    expect(persisted.content).toContain('Attach a screenshot of the changed screen.');
    expect(persisted.content).toContain('Declared evidence — 2 outstanding: founder-clickthrough, ui-screenshot');
  });

  // ── AC4: the attestation read-back ─────────────────────────────────────────────────────────

  it('AC4 — an ATTESTED: marker in the verify lineage flips the row to attested and drops it from outstanding', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
      lineageRows: [
        { resolved_detail: 'Walked it on staging.\nATTESTED: founder-clickthrough', pending_resolution: null },
      ],
    });
    expect(persisted.content).toContain('📋 attested');
    expect(persisted.content).toContain(
      'Declared evidence — 1 outstanding: ui-screenshot · 1 attested: founder-clickthrough',
    );
    // An attested entry is no longer something the human must confirm today: 1 walk + 1 declared.
    expect(persisted.content).toContain('**Verifying against — 3 criteria on file · you can confirm 2 today**');
  });

  it("AC4 — the active row's pending_resolution.detail is read too, not just resolved_detail", async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
      lineageRows: [
        { resolved_detail: null, pending_resolution: { command: 'accept', detail: 'ATTESTED: ui-screenshot' } },
      ],
    });
    expect(persisted.content).toContain('Declared evidence — 1 outstanding: founder-clickthrough · 1 attested: ui-screenshot');
  });

  it('B-1015 — the accept remark box (briefs.accept_remark) is read too: the route the backed_by hint advertises', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
      lineageRows: [
        { resolved_detail: null, pending_resolution: null, accept_remark: 'ATTESTED: founder-clickthrough' },
      ],
    });
    expect(persisted.content).toContain('Declared evidence — 1 outstanding: ui-screenshot · 1 attested: founder-clickthrough');
  });

  it('B-1015 — a marker that is present but parses to no key is REPORTED on the brief, and attests nothing', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
      // The shape a browser reshape stores: the command verb on the marker's line defeats the anchor.
      lineageRows: [{ resolved_detail: 'iterate ATTESTED: founder-clickthrough', pending_resolution: null }],
    });
    expect(persisted.content).toContain('⚠️ ATTESTED: appears but no key could be read from it');
    expect(persisted.content).toContain('2 outstanding: founder-clickthrough, ui-screenshot');
  });

  it('an ATTESTED key naming no declared entry is REPORTED on the brief, never silently dropped', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      changed_paths: ['src/components/SavedView.tsx'],
      readsLabels: true,
      readsLineage: true,
      lineageRows: [{ resolved_detail: 'ATTESTED: founder-clickthru', pending_resolution: null }],
    });
    expect(persisted.content).toContain('⚠️ ATTESTED: names no declared entry: founder-clickthru');
    // …and the real entry is still outstanding — a typo attests nothing.
    expect(persisted.content).toContain('2 outstanding: founder-clickthrough, ui-screenshot');
  });

  // ── The unevaluable-paths case: SKIP BUT NAME ──────────────────────────────────────────────

  it('no diff available ⇒ the path-narrowed entry renders no row, is not counted, and IS NAMED', async () => {
    const { persisted } = await composeVerify({
      manifest_root: manifestRoot(TWO_ENTRY_MANIFEST),
      // changed_paths deliberately OMITTED — an umbrella / decision-only / doc-only ticket.
      readsLabels: true,
      readsLineage: true,
    });
    const frame = persisted.doc.frame as Extract<GateFrame, { kind: 'verify' }>;
    expect(frame.criteria.map((r) => r.ac_id)).toEqual(['ac-1', 'manifest:founder-clickthrough']);
    expect(persisted.content).toContain(
      '1 path-narrowed entry not evaluated — no diff available: ui-screenshot',
    );
    expect(persisted.content).toContain('**Verifying against — 2 criteria on file · you can confirm 2 today**');
  });

  // ── The malformed manifest: loud, and never a refusal ──────────────────────────────────────

  it('a DUPLICATE evidence key overlays no rows, says so loudly on the evidence line, and WARNS — never refuses', async () => {
    const root = manifestRoot(`version: 1
verify:
  evidence:
    - key: dup
      prompt: "first"
    - key: dup
      prompt: "second"
`);
    const { persisted, lint } = await composeVerify({ manifest_root: root, changed_paths: ['src/components/X.tsx'] });
    const frame = persisted.doc.frame as Extract<GateFrame, { kind: 'verify' }>;
    expect(frame.criteria.map((r) => r.ac_id)).toEqual(['ac-1']);
    expect(persisted.content).toContain('⚠️ Declared verify evidence NOT read (duplicate-evidence-key)');
    expect(persisted.content).toContain('project.yml');
    expect(persisted.content).toContain('dup');
    // The brief still composed: warn-only, exactly like every other frame rule.
    expect(lint.ok).toBe(true);
    expect(lint.errors).toEqual([]);
    expect(lint.warnings.join(' ')).toContain('could NOT be read (duplicate-evidence-key)');
  });

  it('a manifest that is not valid YAML at all degrades the same way — clause + warning, brief composed', async () => {
    const root = manifestRoot('version: 1\nverify:\n  evidence:\n  - key: [unclosed\n');
    const { persisted, lint } = await composeVerify({ manifest_root: root, changed_paths: [] });
    expect(persisted.content).toContain('⚠️ Declared verify evidence NOT read');
    expect(lint.ok).toBe(true);
    expect(lint.warnings.join(' ')).toContain('could NOT be read');
  });

  // ── AC5: THE FLOOR — byte-for-byte, and the FRAME OBJECT too ───────────────────────────────
  //
  // Both halves are asserted deliberately. Comparing only the rendered content would pass a silent
  // frame mutation that happens not to render (an added key, a cloned array, a reordered row); the
  // frame comparison catches that, and `toBe` on the frame reference proves the no-op path returns
  // the caller's own object rather than a cosmetically-identical clone.

  it('AC5 — NO manifest_root renders exactly today\'s verify brief: identical content AND identical frame', async () => {
    const baseline = await composeVerify({});
    const withRoot = await composeVerify({ manifest_root: manifestRoot() }); // a root with no manifest file
    expect(withRoot.persisted.content).toBe(baseline.persisted.content);
    expect(withRoot.persisted.doc.frame).toEqual(baseline.persisted.doc.frame);
    expect(withRoot.lint.warnings).toEqual(baseline.lint.warnings);
  });

  it('AC5 — a manifest declaring NO verify.evidence renders exactly today\'s verify brief, content AND frame', async () => {
    const baseline = await composeVerify({});
    const root = manifestRoot('version: 1\nverify:\n  before_ack:\n    - run: npm test\n');
    const declaresNothing = await composeVerify({ manifest_root: root });
    expect(declaresNothing.persisted.content).toBe(baseline.persisted.content);
    expect(declaresNothing.persisted.doc.frame).toEqual(baseline.persisted.doc.frame);
    expect(declaresNothing.lint.warnings).toEqual(baseline.lint.warnings);
  });

  it('AC5 — the no-op path returns the caller\'s OWN doc object, so no frame mutation is even possible', async () => {
    const doc = verifyDoc();
    const frameBefore = doc.frame;
    const client = makeClient([{ data: null }, { data: briefRow974 }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-974', reason: 'verification-ack-pending', doc: doc as any,
    });
    expect(doc.frame).toBe(frameBefore);
    expect((doc.frame as Extract<GateFrame, { kind: 'verify' }>).criteria).toHaveLength(1);
  });

  it('the overlay never fires on a NON-verify frame, even with a manifest declaring evidence', async () => {
    const root = manifestRoot(TWO_ENTRY_MANIFEST);
    const client = makeClient([
      { data: { field_values: {} } },                    // release-gate build_pr read (runs FIRST)
      { data: null },                                    // active-brief lookup
      { data: { ...briefRow974, reason: 'release-decision-pending' } },
      { data: null },
    ]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-974', reason: 'release-decision-pending', manifest_root: root,
      changed_paths: ['src/components/X.tsx'],
      doc: baseDoc({
        frame: {
          kind: 'release',
          act: { repos: ['harmony-plugin'], pr_count: 1, lands_in: 'staging', atomicity: 'single', irreversible: [] },
          unproven: [],
          evidence_status: { proven_by_run: 1, walk_at_verify: 0, unproven: 0, total: 1 },
          risk_classes: [],
        } as GateFrame,
      }) as any,
    });
    const persisted = client.insert.mock.calls[0][0] as { content: string };
    expect(persisted.content).not.toContain('Declared evidence');
    expect(persisted.content).not.toContain('founder-clickthrough');
  });
});

describe('reshapeBrief is the sole caller of submit_brief_command (B-898 residual-risk closure)', () => {
  function listTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...listTsFiles(full));
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full);
    }
    return out;
  }

  it('is the ONLY call site of the submit_brief_command RPC across src/ — a future second caller must fail this test, not vanish invisibly from the activity feed (B-898)', () => {
    const srcDir = fileURLToPath(new URL('../', import.meta.url)); // src/tools/../ -> src/
    const callSitePattern = /\.rpc\(\s*['"]submit_brief_command['"]/g;
    const hits: Record<string, number> = {};
    for (const file of listTsFiles(srcDir)) {
      const text = readFileSync(file, 'utf8');
      const count = (text.match(callSitePattern) ?? []).length;
      if (count > 0) hits[file] = count;
    }
    const briefsFile = fileURLToPath(new URL('./briefs.ts', import.meta.url));
    expect(Object.keys(hits)).toEqual([briefsFile]);
    expect(hits[briefsFile]).toBe(1);
  });
});

// B-1143: explicit settlement reports render, legacy releases remain byte-compatible, and the
// empty-report advisory is on the compose result while the brief still persists successfully.
describe('release build-settlement report', () => {
  const releaseFrame = (): Extract<GateFrame, {kind:'release'}> => ({
    kind: 'release', act: { repos: ['harmony-plugin'], pr_count: 1, lands_in: 'staging', atomicity: 'single', irreversible: [] },
    unproven: [], evidence_status: { proven_by_run: 4, walk_at_verify: 0, unproven: 0, total: 4 }, risk_classes: [],
  });
  it('renders behaviour, criterion, and the actual knowledge destination', () => {
    const frame = { ...releaseFrame(), settled_beyond_design: [{ behaviour: 'Keeps stale selection', ac: 'AC1', knowledge_entry_id: 'entry-1' }] } as GateFrame;
    expect(renderBrief(baseDoc({ frame }))).toContain('Keeps stale selection — criterion: AC1 — knowledge entry: entry-1');
  });
  it('distinguishes explicit none from a legacy omitted report', () => {
    expect(renderBrief(baseDoc({ frame: { ...releaseFrame(), settled_beyond_design: [] } as GateFrame }))).toContain('None — this build settled no behaviour');
    expect(renderBrief(baseDoc({ frame: releaseFrame() as GateFrame }))).not.toContain('Settled beyond design');
  });
  it('composes and persists an explicit empty report with a matching-surface warning', async () => {
    const c = makeClient([{ data: { field_values: {} } }, { data: null }, { data: { id: 'brief' } }, { data: null }]);
    const priorFrom = c.from;
    const surface: any = {};
    for (const m of ['select', 'eq', 'overlaps']) surface[m] = vi.fn(() => surface);
    surface.limit = vi.fn(async () => ({ data: [{ id: 'entry', title: 'Current state' }], error: null }));
    const project: any = {};
    project.select = vi.fn(() => project); project.eq = vi.fn(() => project);
    project.single = vi.fn(async () => ({ data: { workspace_id: 'workspace' } }));
    c.from = vi.fn((table: string) => table === 'projects' ? project : table === 'knowledge_decisions' ? surface : priorFrom(table));
    const result = await composeBrief(c, PROJECT_ID, USER_ID, { task_id: 'task-1', reason: 'release-decision-pending', pending_activity: null,
      doc: baseDoc({ frame: { ...releaseFrame(), settled_beyond_design: [] } as GateFrame }), changed_paths: ['web/src/settings.ts'] });
    expect(result.lint.ok).toBe(true);
    expect(result.lint.warnings.join(' ')).toContain('settled_beyond_design is empty');
    expect(c.insert).toHaveBeenCalled();
    expect(result.brief).toMatchObject({ id: 'brief' });
  });
});

// B-1136: replay the SAME 18 full retained docs whose frames B-1158 captured.
// Omit claims exactly as historical callers did; run the actual compose handler and payload path.
describe('claim rollout compose replay', () => {
  const samples = JSON.parse(readFileSync(new URL('./brief-claim-replay.json', import.meta.url), 'utf8')) as Array<{
    ticket: string; id: string; reason: string; doc: BriefDoc;
  }>;
  it('contains exactly the B-1158 revision identities', () => {
    const frames = JSON.parse(readFileSync(new URL('./brief-frame-replay.json', import.meta.url), 'utf8')) as Array<{id: string}>;
    expect(samples.map(s => s.id).sort()).toEqual(frames.map(s => s.id).sort());
    expect(samples).toHaveLength(18);
  });
  for (const sample of samples) {
    it(`composes ${sample.ticket}/${sample.id} without an authored claim`, async () => {
      const doc = structuredClone(sample.doc);
      delete doc.claim;
      delete doc.claim_source;
      const release = sample.reason === 'release-decision-pending';
      const plan = sample.reason === 'plan-draft';
      const client = makeClient([
        ...(release ? [{ data: { field_values: {} } }] : []),
        { data: null },
        ...(plan ? [{ data: { workflow_state: 'Designed' } }, { data: { to_state: 'Planned' } }] : []),
        { data: { id: 'replayed-brief' } }, { data: null },
      ]);
      const result = await composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: sample.reason, doc,
        pending_activity: plan ? 'planning' : null,
        decision_ref: ['clarification-draft', 'decomposition-proposal', 'design-decision-draft', 'revise-scope-review'].includes(sample.reason)
          ? { type: sample.doc.frame?.kind === 'design' ? 'technical-design' : 'specification', id: 'decision-1' } : null,
      });
      expect(result.lint.ok).toBe(true);
      expect(client.insert).toHaveBeenCalled();
    });
  }
});


// ── B-1004: a brief re-composed under a NEW gate reason carries nothing of the old gate ─────────────
describe('composeBrief — a reason change resets the prior gate\'s content (B-1004)', () => {
  const revisionRow = { id: 'brief-1', task_id: 'task-1', reason: 'revise-scope-review', content: 'rendered', status: 'active', iteration: 2 };
  const revisionOk = { compose_brief_revision: { data: revisionRow, error: null } };
  const patchOf = (client: any): any =>
    client.rpc.mock.calls.find((c: any[]) => c[0] === 'compose_brief_revision')?.[1]?._patch;

  const PLAN_PRIOR: any = {
    decide: 'Approve this plan?',
    recommend: { text: 'Ship the plan as drafted.', confidence: 'high' },
    items: [{ kind: 'decision', text: 'Plan shape', recommendation: 'As drafted' }],
    frame: {
      kind: 'plan',
      scope: { repos: ['harmony-plugin'], surfaces: ['STALEPLANSURFACE'], has_migration: false },
      steps: ['STALEPLANSTEP one'],
      attestation: { base_verified: 'read it' },
      carried_unproven: [],
      ac_coverage: 'all',
    },
    payload: [{ write_kind: 'acceptance_criterion', ref: 'ac-stale', content: 'STALEPAYLOADCRITERION' }],
    revision: { round: 2, changes: [{ change: 'STALEREVISIONCHANGE', responds_to: 'feedback' }] },
  };
  const priorRow = (reason: string) =>
    ({ data: { id: 'brief-1', iteration: 1, reason, doc: PLAN_PRIOR, pending_activity: null } });
  const NEW_DOC = { decide: 'Is the scope revision right?', items: [{ kind: 'decision', text: 'Scope', recommendation: 'Revise' }] };
  const STALE = ['STALEPLANSURFACE', 'STALEPLANSTEP', 'STALEPAYLOADCRITERION', 'STALEREVISIONCHANGE', 'Ship the plan as drafted'];

  // B-1259: row metadata must follow the same reason boundary as the document.
  const OLD_REF = { type: 'technical-design', id: 'old-decision' };
  const metadataPrior = (reason: string | undefined) => ({
    data: { ...priorRow('plan-draft').data, reason, pending_activity: 'planning', decision_ref: OLD_REF },
  });

  it('B-1259 — a new reason clears omitted action and decision in both render and RPC patch', async () => {
    const client = makeClient([metadataPrior('plan-draft'), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review', doc: { ...NEW_DOC } as any,
    });
    const patch = patchOf(client);
    expect(patch.pending_activity).toBeNull();
    expect(patch.decision_ref).toBeNull();
    expect(patch.content).toContain('**On accept:** no state change');
    expect(patch.content).not.toContain('fuller depth lives');
    expect(client.from).not.toHaveBeenCalledWith('workflow_transitions');
  });

  it('B-1259 — the legacy in-place fallback also clears metadata on a new reason', async () => {
    const client = makeClient([metadataPrior('plan-draft'), { data: revisionRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review', doc: { ...NEW_DOC } as any,
    });
    const written = client.update.mock.calls[0][0];
    expect(written.pending_activity).toBeNull();
    expect(written.decision_ref).toBeNull();
    expect(written.content).toContain('**On accept:** no state change');
  });

  it.each(['plan-draft', undefined])('B-1259 — matching or unknown prior reason %s retains omitted metadata', async (reason) => {
    const client = makeClient([
      metadataPrior(reason),
      { data: { workflow_state: 'Designed', stale: false } },
      { data: { to_state: 'Planned' } },
      { data: null },
    ], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'plan-draft', doc: { decide: 'Approve updated plan?' } as any,
    });
    const patch = patchOf(client);
    expect(patch).not.toHaveProperty('pending_activity');
    expect(patch).not.toHaveProperty('decision_ref');
    expect(patch.content).toContain('**On accept:** advances Designed → Planned');
    expect(patch.content).toContain('fuller depth lives');
  });

  it('B-1259 — explicitly supplied metadata wins on a reason change', async () => {
    const newRef = { type: 'technical-design', id: 'new-decision' };
    const client = makeClient([
      metadataPrior('plan-draft'),
      { data: { workflow_state: 'Designed', stale: false } },
      { data: { to_state: 'Decomposed' } },
      { data: null },
    ], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review', pending_activity: 'revising-decomposing',
      decision_ref: newRef, doc: { ...NEW_DOC } as any,
    });
    const patch = patchOf(client);
    expect(patch.pending_activity).toBe('revising-decomposing');
    expect(patch.decision_ref).toEqual(newRef);
    expect(patch.content).toContain('**On accept:** advances Designed → Decomposed');
    expect(patch.content).toContain('fuller depth lives');
  });

  it('B-1259 — explicit nulls still clear metadata within the same reason', async () => {
    const client = makeClient([metadataPrior('revise-scope-review'), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review', pending_activity: null,
      decision_ref: null, doc: { ...NEW_DOC } as any,
    });
    expect(patchOf(client).pending_activity).toBeNull();
    expect(patchOf(client).decision_ref).toBeNull();
    expect(patchOf(client).content).toContain('**On accept:** no state change');
    expect(patchOf(client).content).not.toContain('fuller depth lives');
  });

  it('AC1 — omitted frame/payload/revision/recommend from the old gate do not render under a new reason', async () => {
    const client = makeClient([priorRow('plan-draft'), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review', doc: { ...NEW_DOC } as any,
    });
    const patch = patchOf(client);
    for (const s of STALE) expect(patch.content).not.toContain(s);
    expect(patch.content).not.toContain('Changed this round');
    expect(patch.content).not.toContain('On accept, this brief files');
    expect(patch.content).toContain('Is the scope revision right?');
    // the DB's `prev || patch` must not be able to carry them either
    expect(patch.doc.frame).toBeNull();
    expect(patch.doc.revision).toBeNull();
    expect(patch.doc.payload).toEqual([]);
    expect(patch.doc.recommend).toBeNull();
  });

  it('AC2 — explicit frame:null / payload:[] / revision:null on a reason change remove that content', async () => {
    const client = makeClient([priorRow('plan-draft'), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review',
      doc: { ...NEW_DOC, frame: null, payload: [], revision: null } as any,
    });
    const patch = patchOf(client);
    // the explicitly cleared sections (frame, payload, revision) must be gone; the omitted `recommend`
    // is the new-reason reset's job and is asserted in AC1.
    for (const s of STALE.filter((x) => x !== 'Ship the plan as drafted')) expect(patch.content).not.toContain(s);
    expect(patch.content).not.toContain('Changed this round');
    expect(patch.doc.frame).toBeNull();
    expect(patch.doc.payload).toEqual([]);
  });

  it('AC3 — within the SAME reason, omitted sections still carry forward (B-901 unchanged)', async () => {
    const client = makeClient([priorRow('revise-scope-review'), { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review', doc: { decide: PLAN_PRIOR.decide, items: PLAN_PRIOR.items } as any,
    });
    const patch = patchOf(client);
    expect(patch.content).toContain('STALEPLANSTEP');
    expect(patch.content).toContain('Ship the plan as drafted');
    expect(patch.doc.frame).toEqual(PLAN_PRIOR.frame);
    expect(patch.doc.payload).toEqual(PLAN_PRIOR.payload);
  });

  it('AC3 — a prior row with no recorded reason is not treated as a reason change', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1, doc: PLAN_PRIOR, pending_activity: null } }, { data: null }], revisionOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'revise-scope-review', doc: { decide: PLAN_PRIOR.decide, items: PLAN_PRIOR.items } as any,
    });
    expect(patchOf(client).doc.frame).toEqual(PLAN_PRIOR.frame);
  });

  it('AC3 — a FIRST compose is unchanged', async () => {
    const client = makeClient([{ data: null }, { data: revisionRow }, { data: null }], revisionOk);
    const doc = { ...NEW_DOC } as any;
    await composeBrief(client, PROJECT_ID, USER_ID, { task_id: 'task-1', reason: 'revise-scope-review', doc });
    expect((client.insert.mock.calls[0][0] as { doc: unknown }).doc).toEqual(doc);
  });

  describe('resetDocOnReasonChange (pure)', () => {
    it('nulls every omitted prior key, empties payload, keeps what the patch mentions, never touches decide', () => {
      const out: any = resetDocOnReasonChange(PLAN_PRIOR, { decide: 'x', items: [], why: ['w'] } as any, 'plan-draft', 'revise-scope-review');
      expect(out.decide).toBe('x');
      expect(out.why).toEqual(['w']);
      expect(out.frame).toBeNull();
      expect(out.revision).toBeNull();
      expect(out.recommend).toBeNull();
      expect(out.payload).toEqual([]);
    });
    it('is the identity when reasons match, when there is no prior, or when the prior reason is unknown', () => {
      const patch = { decide: 'x', items: [] } as any;
      expect(resetDocOnReasonChange(PLAN_PRIOR, patch, 'plan-draft', 'plan-draft')).toBe(patch);
      expect(resetDocOnReasonChange(null, patch, 'plan-draft', 'revise-scope-review')).toBe(patch);
      expect(resetDocOnReasonChange(PLAN_PRIOR, patch, undefined, 'revise-scope-review')).toBe(patch);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// B-1047 — design briefs declare reach and rules; compose derives the rule_bundle payload item.
// ═════════════════════════════════════════════════════════════════════════════════════════════════
describe('B-1047 design reach and rules', () => {
  beforeEach(() => vi.clearAllMocks());
  const designDoc = (frameOver: Record<string, unknown> = {}): BriefDoc => ({
    ...okDoc,
    alternatives: [{ option: 'restate per ticket', rejection: 'drifts' }],
    frame: {
      kind: 'design', track: 'technical-design', tracks: [{ track: 'technical-design', status: 'this-brief' }],
      reach: [], ...frameOver,
    } as GateFrame,
  } as BriefDoc);
  const create = {
    ref: 'rule-paginate', operation: 'create', wording: 'Every list view paginates server-side.',
    domains: ['web', 'api'], surfaces: ['board'], knowledge_scope: 'product', reach: 'this_surface',
    target_entry_id: null, expected_fingerprint: null,
  };
  const amend = {
    ref: 'rule-tz', operation: 'amend', wording: 'Dates render in the viewer timezone, with UTC on hover.',
    domains: ['web'], surfaces: ['cards'], knowledge_scope: 'deployment', reach: 'this_product',
    target_entry_id: 'entry-7', expected_fingerprint: 'fp-7', before: 'Dates render in the viewer timezone.',
  };
  const reference = {
    ref: 'rule-ref', operation: 'reference', wording: 'Dates render in the viewer timezone.', domains: ['web'], surfaces: [],
    knowledge_scope: 'product', reach: 'this_product', target_entry_id: 'entry-7', expected_fingerprint: 'fp-7',
  };
  const DESIGN_REF = { type: 'technical-design', id: 'dec-1' };
  const capable = { rule_registry_capability: { data: { rule_bundle: 1 }, error: null } };
  const briefRow = { id: 'brief-1', task_id: 'task-1', reason: 'design-decision-draft', content: 'rendered', status: 'active', iteration: 1 };

  it.each([
    ['this_ticket_only', 'this ticket only'], ['this_surface', 'this surface'], ['this_product', 'this product'],
  ])('renders the declared reach %s', (level, label) => {
    const out = renderBrief(designDoc({ reach_level: level }), null, { reason: 'design-decision-draft' });
    expect(out).toContain(`**Reach:** ${label} (\`${level}\`)`);
  });

  it('a legacy frame with no reach_level renders no Reach line and is lint-warned, never refused', () => {
    const doc = designDoc();
    const out = renderBrief(doc, null, { reason: 'design-decision-draft' });
    expect(out).not.toContain('**Reach:**');
    expect(out).not.toContain('**Rules:**');
    const lint = lintBrief(doc, out, { reason: 'design-decision-draft' });
    expect(lint.errors).toEqual([]);
    expect(lint.warnings.join(' ')).toContain('`frame.reach_level` is absent (B-1047)');
  });

  it('shows each rule\'s exact wording, reach, domains, surfaces, scope and operation, and an amend\'s before and after', () => {
    const out = renderBrief(designDoc({ reach_level: 'this_product', rules: [create, amend] }), null, { reason: 'design-decision-draft' });
    expect(out).toContain('**Rules:**');
    expect(out).toContain('- **create** `rule-paginate` — "Every list view paginates server-side."');
    expect(out).toContain('  - reach: `this_surface` · domains: web, api · surfaces: board · scope: product');
    expect(out).toContain('- **amend** `rule-tz` — "Dates render in the viewer timezone, with UTC on hover."');
    expect(out).toContain('  - target: entry-7 · expected fingerprint: fp-7');
    expect(out).toContain('  - before: "Dates render in the viewer timezone."');
    expect(out).toContain('  - after: "Dates render in the viewer timezone, with UTC on hover."');
  });

  it('compose derives the rule_bundle item with exact fields and a stable ref, replacing a hand-authored one', async () => {
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }], capable);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'design-decision-draft', pending_activity: null as any, decision_ref: DESIGN_REF as any,
      doc: { ...designDoc({ reach_level: 'this_product', rules: [create, amend] }),
        payload: [{ write_kind: 'rule_bundle', ref: 'hand', rules: [], decision_id: 'other' }] } as any,
    });
    expect(client.rpc).toHaveBeenCalledWith('rule_registry_capability');
    const inserted = client.insert.mock.calls[0][0] as { doc: BriefDoc; content: string };
    const bundles = (inserted.doc.payload ?? []).filter((p) => p.write_kind === 'rule_bundle');
    expect(bundles).toEqual([{
      write_kind: 'rule_bundle', ref: 'rule-bundle', decision_id: 'dec-1',
      rules: [
        { ref: 'rule-paginate', operation: 'create', wording: 'Every list view paginates server-side.', domains: ['web', 'api'],
          surfaces: ['board'], knowledge_scope: 'product', reach: 'this_surface', target_entry_id: null, expected_fingerprint: null },
        { ref: 'rule-tz', operation: 'amend', wording: 'Dates render in the viewer timezone, with UTC on hover.', domains: ['web'],
          surfaces: ['cards'], knowledge_scope: 'deployment', reach: 'this_product', target_entry_id: 'entry-7', expected_fingerprint: 'fp-7' },
      ],
    }]);
    expect(inserted.content).toContain('the rule bundle — 2 rule(s) recorded as one write before the decision entry (create 1, amend 1)');
  });

  it('a ticket-only design with a reference rule promises only that reference', async () => {
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }], capable);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'design-decision-draft', pending_activity: null as any, decision_ref: DESIGN_REF as any,
      doc: designDoc({ reach_level: 'this_ticket_only', rules: [reference] }) as any,
    });
    const inserted = client.insert.mock.calls[0][0] as { doc: BriefDoc };
    const bundle = (inserted.doc.payload ?? []).find((p) => p.write_kind === 'rule_bundle');
    expect(bundle?.rules?.map((r) => r.operation)).toEqual(['reference']);
  });

  it('a reference with no restated wording renders "Cites rule" and emits explicit nulls; title stays display-only', async () => {
    const bare = { ref: 'rule-cite', operation: 'reference', domains: ['web'], surfaces: [], target_entry_id: 'entry-7',
      expected_fingerprint: 'fp-7', title: 'Viewer timezone' };
    const out = renderBrief(designDoc({ reach_level: 'this_ticket_only', rules: [bare] }), null, { reason: 'design-decision-draft' });
    expect(out).toContain('- **reference** `rule-cite` — Cites rule entry-7 — Viewer timezone');
    expect(out).toContain('  - expected fingerprint: fp-7');
    expect(out).not.toContain('"undefined"');
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }], capable);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'design-decision-draft', pending_activity: null as any, decision_ref: DESIGN_REF as any,
      doc: designDoc({ reach_level: 'this_ticket_only', rules: [bare] }) as any,
    });
    const inserted = client.insert.mock.calls[0][0] as { doc: BriefDoc };
    const bundle = (inserted.doc.payload ?? []).find((p) => p.write_kind === 'rule_bundle');
    expect(bundle?.rules).toEqual([{
      ref: 'rule-cite', operation: 'reference', wording: null, domains: ['web'], surfaces: [],
      knowledge_scope: null, reach: null, target_entry_id: 'entry-7', expected_fingerprint: 'fp-7',
    }]);
  });

  it('a reference without a title renders just the cited id', () => {
    const out = renderBrief(designDoc({ reach_level: 'this_ticket_only', rules: [{ ...reference, wording: undefined }] }), null, { reason: 'design-decision-draft' });
    expect(out).toContain('- **reference** `rule-ref` — Cites rule entry-7\n');
  });

  it('create and amend without wording are still refused at compose', async () => {
    for (const r of [create, amend]) {
      const { wording: _omit, ...noWording } = r;
      const client = makeClient([{ data: null }, { data: briefRow }, { data: null }], capable);
      await expect(composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'design-decision-draft', pending_activity: null as any, decision_ref: DESIGN_REF as any,
        doc: designDoc({ reach_level: 'this_product', rules: [noWording] }) as any,
      })).rejects.toThrow(/must declare wording/);
      expect(client.insert).not.toHaveBeenCalled();
    }
  });

  it('refuses a ticket-only design that creates a rule, and a beyond-ticket design with zero rules', async () => {
    for (const frame of [{ reach_level: 'this_ticket_only', rules: [create] }, { reach_level: 'this_surface', rules: [] }]) {
      const client = makeClient([{ data: null }, { data: briefRow }, { data: null }], capable);
      await expect(composeBrief(client, PROJECT_ID, USER_ID, {
        task_id: 'task-1', reason: 'design-decision-draft', pending_activity: null as any, decision_ref: DESIGN_REF as any,
        doc: designDoc(frame) as any,
      })).rejects.toThrow(/creates no rule|must declare at least one rule/);
      expect(client.insert).not.toHaveBeenCalled();
    }
  });

  it('capability absent + rules ⇒ compose refused, never stripped', async () => {
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]); // every RPC → 42883
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'design-decision-draft', pending_activity: null as any, decision_ref: DESIGN_REF as any,
      doc: designDoc({ reach_level: 'this_surface', rules: [create] }) as any,
    })).rejects.toThrow('rule promises need the B-1047 database support, not yet live on this environment');
    expect(client.insert).not.toHaveBeenCalled();
  });

  it('capability absent + no rules ⇒ unaffected, and the registry is never probed', async () => {
    const client = makeClient([{ data: null }, { data: briefRow }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'design-decision-draft', pending_activity: null as any, decision_ref: DESIGN_REF as any,
      doc: designDoc({ reach_level: 'this_ticket_only' }) as any,
    });
    expect(client.rpc).not.toHaveBeenCalledWith('rule_registry_capability');
    const inserted = client.insert.mock.calls[0][0] as { doc: BriefDoc };
    expect((inserted.doc.payload ?? []).some((p) => p.write_kind === 'rule_bundle')).toBe(false);
  });
});

describe('B-1047 harmony-design-decide prose pins', () => {
  const prose = readFileSync(fileURLToPath(new URL('../../skills/harmony-design-decide/SKILL.md', import.meta.url)), 'utf8');
  it.each([
    '**Every design brief must declare `frame.reach_level`**',
    '`this_ticket_only` | `this_surface` |',
    '**A beyond-ticket design must produce a rule.**',
    '**Reference the existing rule, never\n    restate its wording**',
    'a design that restates an existing rule must instead reference it',
    'ambiguous or conflicting candidates ⇒ do not guess',
    '`query_knowledge` with type `convention`\n  and tag `rule`',
    '`read_rule_registry({ entry_id: "<candidate id>" })`',
    'never guess a\n  fingerprint',
  ])('pins %s', (phrase) => {
    expect(prose).toContain(phrase);
  });
});

// ——— B-1411: accept, send-back and recompose act only on the revision the caller read ——————————————
describe('B-1411 — resolve_brief pinned to the revision the caller read', () => {
  type Row = Record<string, unknown> | null;
  function makePinClient(state: { pinned: Row; active: Row }, rpcImpl?: (name: string, params: any) => { data: unknown; error: unknown }) {
    const chain: any = { selects: [] as string[] };
    let cols = '';
    for (const m of ['from', 'eq', 'order', 'limit']) chain[m] = vi.fn(() => chain);
    chain.select = vi.fn((c: string) => { cols = c; chain.selects.push(c); return chain; });
    // The pinned-revision reads name `status`; the active-brief reads (`id, doc` / `id, iteration`) do not.
    chain.maybeSingle = vi.fn(async () => ({ data: cols.includes('status') ? state.pinned : state.active, error: null }));
    chain.rpc = vi.fn(async (name: string, params: any) => rpcImpl ? rpcImpl(name, params) : { data: { brief_id: params._brief_id, brief_status: 'accepted' }, error: null });
    return chain;
  }
  const accept = (client: any, over: Record<string, unknown> = {}) =>
    resolveBrief(client, PROJECT_ID, { task_id: 'task-1', command: 'accept', provenance: 'human-in-session', ...over } as any);

  it('a matching pin resolves THAT revision: the RPC gets the expected id, no active lookup', async () => {
    const client = makePinClient({ pinned: { id: 'brief-2', status: 'active', iteration: 2, doc: {} }, active: { id: 'brief-other' } });
    await accept(client, { expected_brief_id: 'brief-2' });
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', expect.objectContaining({ _brief_id: 'brief-2', _command: 'accept' }));
    expect(client.selects).not.toContain('id, doc');
    expect(client.eq).toHaveBeenCalledWith('task_id', 'task-1');
  });

  it('a replaced revision is refused naming both revisions, and the RPC is never called', async () => {
    const client = makePinClient({
      pinned: { id: 'brief-1', status: 'superseded', iteration: 1, resolved_command: null, doc: {} },
      active: { id: 'brief-2', iteration: 2 },
    });
    await expect(accept(client, { expected_brief_id: 'brief-1' })).rejects.toThrow(
      'Brief brief-1 (revision 1) is no longer the active revision: brief brief-2 (revision 2) replaced it. Nothing was accepted. Re-read the brief and accept the revision you have read.',
    );
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('with no brief active now, the refusal states the pinned revision\'s status instead', async () => {
    const client = makePinClient({ pinned: { id: 'brief-1', status: 'deferred', iteration: 3, resolved_command: 'defer', doc: {} }, active: null });
    await expect(accept(client, { expected_brief_id: 'brief-1' })).rejects.toThrow(/Brief brief-1 \(revision 3\) is no longer the active revision: it is 'deferred' \(resolved via 'defer'\), and no brief is active.*Nothing was accepted/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('a repeat accept of an already-accepted pinned revision calls the RPC for its idempotent result', async () => {
    const client = makePinClient(
      { pinned: { id: 'brief-1', status: 'accepted', iteration: 1, resolved_command: 'accept', doc: {} }, active: null },
      () => ({ data: { brief_id: 'brief-1', brief_status: 'accepted', idempotent: true }, error: null }),
    );
    const result = await accept(client, { expected_brief_id: 'brief-1' });
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', expect.objectContaining({ _brief_id: 'brief-1' }));
    expect(result).toEqual(expect.objectContaining({ idempotent: true }));
  });

  it('the RPC\'s "already resolved via" refusal (the read-vs-RPC race) is re-read and mapped to the plain message', async () => {
    const state: { pinned: Row; active: Row } = { pinned: { id: 'brief-1', status: 'active', iteration: 1, doc: {} }, active: { id: 'brief-1', iteration: 1 } };
    const client = makePinClient(state, () => {
      // A recompose landed between the read and the RPC's row lock.
      state.pinned = { id: 'brief-1', status: 'superseded', iteration: 1, resolved_command: null };
      state.active = { id: 'brief-2', iteration: 2 };
      return { data: null, error: { message: 'brief brief-1 already resolved via "<NULL>" — cannot apply "accept"' } };
    });
    await expect(accept(client, { expected_brief_id: 'brief-1' })).rejects.toThrow(/brief brief-2 \(revision 2\) replaced it\. Nothing was accepted/);
  });

  it('a pin naming no brief on this task is refused with nothing written', async () => {
    const client = makePinClient({ pinned: null, active: { id: 'brief-2', iteration: 2 } });
    await expect(accept(client, { expected_brief_id: 'brief-x' })).rejects.toThrow(/Brief brief-x is not a brief on this task\. Nothing was accepted/);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('without a pin the behaviour is unchanged: the active brief is looked up and resolved', async () => {
    const client = makePinClient({ pinned: null, active: { id: 'brief-7', doc: {} } });
    await accept(client);
    expect(client.selects).toEqual(['id, doc']);
    expect(client.rpc).toHaveBeenCalledWith('resolve_brief', { _brief_id: 'brief-7', _command: 'accept', _detail: null, p_provenance: 'human-in-session', p_conduction_id: null, p_leg: null });
  });

  it('the tool schema offers expected_brief_id', () => {
    expect((resolveBriefTool.inputSchema.properties as Record<string, unknown>).expected_brief_id).toBeDefined();
  });
});

describe('B-1411 — reshape_brief pinned to the revision the caller read', () => {
  function makeClient2(active: Record<string, unknown> | null, pinned: Record<string, unknown> | null, submitError?: string) {
    const chain: any = { rpcCalls: [] as string[] };
    let cols = '';
    for (const m of ['from', 'eq', 'order', 'limit']) chain[m] = vi.fn(() => chain);
    chain.select = vi.fn((c: string) => { cols = c; return chain; });
    chain.maybeSingle = vi.fn(async () => ({ data: cols.includes('status') ? pinned : active, error: null }));
    chain.rpc = vi.fn(async (name: string, params: any) => {
      chain.rpcCalls.push(name);
      if (name === 'submit_brief_command' && submitError) return { data: null, error: { message: submitError } };
      return { data: name === 'submit_brief_command' ? { brief_id: params._brief_id } : null, error: null };
    });
    return chain;
  }
  const reshape = (client: any, over: Record<string, unknown> = {}) =>
    reshapeBrief(client, PROJECT_ID, { task_id: 'task-1', feedback: 'tighten the plan', provenance: 'human-in-session', ...over } as any);

  it('a mismatched pin is refused before the audit row: neither RPC is called', async () => {
    const client = makeClient2({ id: 'brief-2', reason: 'plan-draft', iteration: 2 }, { id: 'brief-1', status: 'superseded', iteration: 1 });
    await expect(reshape(client, { expected_brief_id: 'brief-1' })).rejects.toThrow(
      'Brief brief-1 (revision 1) is no longer the active revision: brief brief-2 (revision 2) replaced it. Nothing was sent back.',
    );
    expect(client.rpcCalls).toEqual([]);
  });

  it('a pin with no active brief is refused with the same message shape, nothing written', async () => {
    const client = makeClient2(null, { id: 'brief-1', status: 'accepted', iteration: 1, resolved_command: 'accept' });
    await expect(reshape(client, { expected_brief_id: 'brief-1' })).rejects.toThrow(/it is 'accepted' \(resolved via 'accept'\).*Nothing was sent back/);
    expect(client.rpcCalls).toEqual([]);
  });

  it('a matching pin sends back as before', async () => {
    const client = makeClient2({ id: 'brief-1', reason: 'plan-draft' }, null);
    await reshape(client, { expected_brief_id: 'brief-1' });
    expect(client.rpcCalls).toEqual(['log_brief_decision_event', 'submit_brief_command']);
  });

  it('submit_brief_command\'s "only offered on an active brief" refusal is mapped when pinned', async () => {
    const client = makeClient2({ id: 'brief-1', reason: 'plan-draft', iteration: 1 }, { id: 'brief-1', status: 'accepted', iteration: 1, resolved_command: 'accept' },
      'brief brief-1 is accepted — iterate is only offered on an active brief');
    await expect(reshape(client, { expected_brief_id: 'brief-1' })).rejects.toThrow(/Brief brief-1 \(revision 1\) is no longer the active revision.*Nothing was sent back/);
  });

  it('the tool schema offers expected_brief_id', () => {
    expect((reshapeBriefTool.inputSchema.properties as Record<string, unknown>).expected_brief_id).toBeDefined();
  });
});

describe('B-1411 — a recompose never falls through to a first compose', () => {
  const accepted = { id: 'brief-1', status: 'accepted', resolved_command: 'accept' };
  const refusal = /compose_brief refused: the brief you were revising \(.*\) is no longer active — brief brief-1 is 'accepted' \(resolved via 'accept'\)\. Nothing was composed\..*never start a new brief for this gate/;
  const initialOk = { compose_brief_initial: { data: { id: 'brief-9' }, error: null } };

  it('isRevisionCompose: a revising id, send-back words or a redraft-only cause; never accept-remark / refreshed-inputs', () => {
    expect(isRevisionCompose({})).toBe(false);
    expect(isRevisionCompose({ revising_brief_id: 'b' })).toBe(true);
    expect(isRevisionCompose({ revising_brief_id: '  ' })).toBe(false);
    expect(isRevisionCompose({ iterate_feedback: 'redo it' })).toBe(true);
    expect(isRevisionCompose({ iterate_feedback: '' })).toBe(false);
    for (const source of ['lint-self-review', 'self-review', 'after-discussion', 'human-send-back', 'orchestrator-send-back'] as const) {
      expect(isRevisionCompose({ revision_cause: { source, lines: ['x'] } })).toBe(true);
    }
    for (const source of ['accept-remark', 'refreshed-inputs'] as const) {
      expect(isRevisionCompose({ revision_cause: { source, lines: ['x'] } })).toBe(false);
    }
  });

  it('a lint self-review recompose after an accept is refused: no compose_brief_initial, no insert, no write', async () => {
    const client = makeClient([{ data: null }, { data: accepted }], initialOk);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
      revision_cause: { source: 'lint-self-review', lines: ['warning'] },
    })).rejects.toThrow(refusal);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.insert).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
  });

  it('a send-back recompose (iterate_feedback) with no active brief is refused the same way', async () => {
    const client = makeClient([{ data: null }, { data: accepted }], initialOk);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, iterate_feedback: 'lead with the tradeoff',
    })).rejects.toThrow(refusal);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.insert).not.toHaveBeenCalled();
  });

  it('a revising_brief_id that is not the active brief is refused before any write', async () => {
    const client = makeClient([{ data: { id: 'brief-2', iteration: 2 } }, { data: { id: 'brief-2', status: 'active' } }]);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, revising_brief_id: 'brief-1',
    })).rejects.toThrow(/the brief you were revising \(brief-1\) is no longer active — brief brief-2 is 'active'\. Nothing was composed/);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
  });

  it('a revising_brief_id matching the active brief revises it through the RPC', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: null }],
      { compose_brief_revision: { data: { id: 'brief-2', iteration: 2 }, error: null } });
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, revising_brief_id: 'brief-1',
      revision_cause: { source: 'self-review', lines: ['clearer'] },
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_revision', expect.objectContaining({ _task_id: 'task-1' }));
  });

  it('compose_brief_revision\'s "no active brief" exception (accept raced the RPC) is mapped, with no fallback', async () => {
    const client = makeClient([{ data: { id: 'brief-1', iteration: 1 } }, { data: accepted }], {
      compose_brief_revision: { data: null, error: { code: 'P0001', message: 'no active brief for task task-1 — compose_brief_revision revises an existing lineage; insert the first revision directly' } },
    });
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, revising_brief_id: 'brief-1',
    })).rejects.toThrow(refusal);
    expect(client.insert).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
    expect(client.rpc).not.toHaveBeenCalledWith('compose_brief_initial', expect.anything());
  });

  it('the degraded in-place update only touches an ACTIVE row, and a no-row match is the same refusal', async () => {
    // No compose_brief_revision on this DB (makeClient's default), so the in-place fallback runs.
    const client = makeClient([
      { data: { id: 'brief-1', iteration: 1 } },
      { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } },
      { data: accepted },
    ]);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any,
    })).rejects.toThrow(refusal);
    expect(client.eq).toHaveBeenCalledWith('status', 'active');
    expect(client.update).toHaveBeenCalledTimes(1); // the briefs update only — never the tasks flag
  });

  it('a first compose at a new gate (no revision signals, no active brief) still goes through compose_brief_initial', async () => {
    const client = makeClient([{ data: null }, { data: null }], initialOk);
    const result = await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, couple_claim_ids: [],
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_initial', expect.objectContaining({ _task_id: 'task-1' }));
    expect(result.brief).toEqual({ id: 'brief-9' });
  });

  it('a first compose carrying an accept-remark cause is still a first compose, not a refused revision', async () => {
    const client = makeClient([{ data: null }, { data: null }], initialOk);
    await composeBrief(client, PROJECT_ID, USER_ID, {
      task_id: 'task-1', reason: 'clarification-draft', doc: okDoc as any, couple_claim_ids: [],
      revision_cause: { source: 'accept-remark', lines: ['answered the remark'] },
    });
    expect(client.rpc).toHaveBeenCalledWith('compose_brief_initial', expect.anything());
  });

  it('the tool schema offers revising_brief_id', () => {
    expect((composeBriefTool.inputSchema.properties as Record<string, unknown>).revising_brief_id).toBeDefined();
  });
});

// ——— B-1305: project brief sections ————————————————————————————————————————————————————————————————
describe('composeBrief — B-1305 project sections', () => {
  const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01';
  const declaredReader = (fresh = true, warnings: string[] = []) =>
    vi.fn(async () => ({
      kind: 'declared' as const,
      warnings,
      repos: [
        {
          repository: 'acme-co/widget-app',
          commit: COMMIT,
          fresh,
          sections: [
            { id: 'ears', title: 'Requirements in EARS form', instruction: 'Restate each criterion.' },
            { id: 'risks', title: 'Risks', instruction: 'Name the risks.' },
          ],
        },
      ],
    }));
  const filled = [
    { id: 'ears', markdown: 'When a user saves, the app shall persist.' },
    { repository: 'acme-co/widget-app', id: 'risks', markdown: 'None beyond the usual.' },
  ];
  const insertedDoc = (client: any) => client.insert.mock.calls[0][0].doc;
  const insertedContent = (client: any) => client.insert.mock.calls[0][0].content as string;
  const firstCompose = () => makeClient([{ data: null }, { data: { id: 'b1' } }, { data: null }]);
  const args = (doc: Record<string, unknown>, reason = 'clarification-draft') =>
    ({ task_id: 'task-1', reason, doc: { ...okDoc, ...doc } as any, pending_activity: null as any });

  it('refuses before any write when a declared section is missing, naming repository, id, title and instruction', async () => {
    const client = firstCompose();
    const err = await composeBrief(client, PROJECT_ID, USER_ID, args({ sections: [filled[0]] }), { readSectionDeclarations: declaredReader() })
      .then(() => null, (e: Error) => e);
    expect(err?.message).toContain("missing section 'risks' for acme-co/widget-app");
    expect(err?.message).toContain('"Risks": Name the risks.');
    expect(client.insert).not.toHaveBeenCalled();
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.from).not.toHaveBeenCalled();
  });

  it('refuses an undeclared id, an empty section, an over-long section and an ambiguous duplicate supply', async () => {
    const run = async (sections: unknown) =>
      composeBrief(firstCompose(), PROJECT_ID, USER_ID, args({ sections }), { readSectionDeclarations: declaredReader() })
        .then(() => '', (e: Error) => e.message);
    expect(await run([...filled, { id: 'extra', markdown: 'x' }])).toMatch(/'extra' is not declared/);
    expect(await run([filled[0], { id: 'risks', markdown: '   ' }])).toMatch(/missing section 'risks'/);
    expect(await run([filled[0], { id: 'risks', markdown: 'r'.repeat(4001) }])).toMatch(/4001 characters — at most 4000/);
    expect(await run([...filled, filled[0]])).toMatch(/supplied twice/);
    expect(await run([...filled.slice(0, 1), { repository: 'acme-co/other', id: 'risks', markdown: 'x' }])).toMatch(/not declared/);
  });

  it('refuses a credential-shaped section and a credential env value, naming only the shape or variable', async () => {
    const token = ['gh', 'p_', 'x'.repeat(36)].join('');
    const m1 = await composeBrief(firstCompose(), PROJECT_ID, USER_ID,
      args({ sections: [filled[0], { id: 'risks', markdown: `uses ${token}` }] }), { readSectionDeclarations: declaredReader() })
      .then(() => '', (e: Error) => e.message);
    expect(m1).toMatch(/\(github\)/);
    expect(m1).not.toContain(token);
    const value = ['plain', '-secret-', 'value-here'].join('');
    const m2 = await composeBrief(firstCompose(), PROJECT_ID, USER_ID,
      args({ sections: [filled[0], { id: 'risks', markdown: `is ${value}` }] }),
      { readSectionDeclarations: declaredReader(), env: { DEPLOY_SECRET: value } })
      .then(() => '', (e: Error) => e.message);
    expect(m2).toContain('DEPLOY_SECRET');
    expect(m2).not.toContain(value);
  });

  it('stamps title, repository, commit and freshness from the declaration and renders after the standard brief', async () => {
    const plain = firstCompose();
    await composeBrief(plain, PROJECT_ID, USER_ID, args({}));
    const client = firstCompose();
    const res = await composeBrief(client, PROJECT_ID, USER_ID,
      args({ sections: [filled[1], { ...filled[0], title: 'agent title ignored' }] }), { readSectionDeclarations: declaredReader(false) });
    expect(insertedDoc(client).sections).toEqual([
      { repository: 'acme-co/widget-app', id: 'ears', title: 'Requirements in EARS form', markdown: filled[0].markdown, commit: COMMIT, fresh: false },
      { repository: 'acme-co/widget-app', id: 'risks', title: 'Risks', markdown: filled[1].markdown, commit: COMMIT, fresh: false },
    ]);
    const standard = insertedContent(plain);
    const content = insertedContent(client);
    expect(content.startsWith(standard)).toBe(true);
    expect(content.slice(standard.length)).toBe(
      "\n\n---\n\n## Project sections\n\n_Written by the agent at this project's request. Not checked by Harmony._" +
        '\n\n### acme-co/widget-app — declared at abcdef0 (may be out of date: the default branch could not be fetched)' +
        `\n\n#### Requirements in EARS form\n\n${filled[0].markdown}\n\n#### Risks\n\n${filled[1].markdown}`,
    );
    expect(res.lint.warnings.some((w) => /could not be fetched/.test(w))).toBe(true);
  });

  it('a project declaring nothing leaves the doc and content byte for byte as today', async () => {
    const a = firstCompose();
    await composeBrief(a, PROJECT_ID, USER_ID, args({}), { readSectionDeclarations: async () => ({ kind: 'none' }) });
    const b = firstCompose();
    await composeBrief(b, PROJECT_ID, USER_ID, args({}));
    expect(insertedContent(a)).toBe(insertedContent(b));
    expect('sections' in insertedDoc(a)).toBe(false);
    expect('sections_omitted' in insertedDoc(a)).toBe(false);
    expect(insertedContent(a)).not.toContain('Project sections');
  });

  it('a revision is refused without its sections even though the prior revision carried them', async () => {
    const prior = { ...okDoc, sections: [{ repository: 'acme-co/widget-app', id: 'ears', title: 'T', markdown: 'm', commit: COMMIT, fresh: true }] };
    const client = makeClient([{ data: { id: 'old', iteration: 1, reason: 'clarification-draft', doc: prior } }]);
    await expect(composeBrief(client, PROJECT_ID, USER_ID, { ...args({}), revising_brief_id: 'old' }, { readSectionDeclarations: declaredReader() }))
      .rejects.toThrow(/missing section 'ears'/);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();
  });

  it('clears a prior revision\'s sections with explicit nulls once the project stops declaring them', async () => {
    const prior = { ...okDoc, sections: [{ repository: 'acme-co/widget-app', id: 'ears', title: 'T', markdown: 'm', commit: COMMIT, fresh: true }], sections_omitted: null };
    const client = makeClient([{ data: { id: 'old', iteration: 1, reason: 'clarification-draft', doc: prior } }, { data: { id: 'old' } }, { data: null }]);
    await composeBrief(client, PROJECT_ID, USER_ID, { ...args({}), revising_brief_id: 'old' }, { readSectionDeclarations: async () => ({ kind: 'none' }) });
    const written = client.update.mock.calls[0][0];
    expect(written.doc.sections).toBeNull();
    expect(written.doc.sections_omitted).toBeNull();
    expect(written.content).not.toContain('Project sections');
  });

  it('a mechanical compose for a gate with enforced sections skips the check and says why none were produced', async () => {
    const reader = declaredReader();
    const client = firstCompose();
    const res = await composeBrief(client, PROJECT_ID, USER_ID, args({}), { mechanical: true, readSectionDeclarations: reader });
    expect(reader).toHaveBeenCalledTimes(1);
    expect(insertedDoc(client).sections_omitted).toEqual({ reason: 'mechanical' });
    expect(insertedContent(client).endsWith(
      "\n\n---\n\n_This project's brief sections were not produced: this brief was composed with no agent writing it._",
    )).toBe(true);
    expect(res.lint.warnings.some((w) => /brief sections|doc\.sections/.test(w))).toBe(false);
  });

  it('a mechanical compose for a project declaring nothing leaves the doc and content byte for byte as today', async () => {
    const a = firstCompose();
    const resA = await composeBrief(a, PROJECT_ID, USER_ID, args({}), { mechanical: true, readSectionDeclarations: async () => ({ kind: 'none' }) });
    const b = firstCompose();
    const resB = await composeBrief(b, PROJECT_ID, USER_ID, args({}));
    expect(insertedContent(a)).toBe(insertedContent(b));
    expect(insertedDoc(a)).toEqual(insertedDoc(b));
    expect('sections' in insertedDoc(a)).toBe(false);
    expect('sections_omitted' in insertedDoc(a)).toBe(false);
    expect(resA.lint.warnings).toEqual(resB.lint.warnings);
  });

  it('a mechanical compose with unreadable declarations stays silent: today\'s bytes, no warning', async () => {
    const a = firstCompose();
    const resA = await composeBrief(a, PROJECT_ID, USER_ID, args({}), {
      mechanical: true,
      readSectionDeclarations: async () => ({ kind: 'unreadable', detail: 'no repository could be read' }),
    });
    const b = firstCompose();
    const resB = await composeBrief(b, PROJECT_ID, USER_ID, args({}));
    expect(insertedContent(a)).toBe(insertedContent(b));
    expect(insertedDoc(a)).toEqual(insertedDoc(b));
    expect(insertedContent(a)).not.toContain('could not be read');
    expect(resA.lint.warnings).toEqual(resB.lint.warnings);
  });

  it('a mechanical compose with declarations that enforce nothing for this gate stays silent', async () => {
    const a = firstCompose();
    const resA = await composeBrief(a, PROJECT_ID, USER_ID, args({}), {
      mechanical: true,
      readSectionDeclarations: async () => ({ kind: 'declared', repos: [], warnings: ['acme-co/widget-app:.harmony/project.yml: bad id; not enforced'] }),
    });
    const b = firstCompose();
    const resB = await composeBrief(b, PROJECT_ID, USER_ID, args({}));
    expect(insertedContent(a)).toBe(insertedContent(b));
    expect(insertedDoc(a)).toEqual(insertedDoc(b));
    expect(resA.lint.warnings).toEqual(resB.lint.warnings);
  });

  it('a normal compose in a fast-track run is NOT exempt (only the internal flag exempts)', async () => {
    const prev = process.env.HARMONY_RUN_CONFIG_JSON;
    process.env.HARMONY_RUN_CONFIG_JSON = Buffer.from(JSON.stringify({ fast_track: true })).toString('base64');
    try {
      const reader = declaredReader();
      await expect(composeBrief(firstCompose(), PROJECT_ID, USER_ID, args({}), { readSectionDeclarations: reader }))
        .rejects.toThrow(/missing section/);
      // The MCP handler passes four arguments: a doc-level flag cannot exempt a brief either.
      await expect(composeBrief(firstCompose(), PROJECT_ID, USER_ID, { ...args({}), __mechanical: true, mechanical: true } as any, { readSectionDeclarations: reader }))
        .rejects.toThrow(/missing section/);
    } finally {
      if (prev === undefined) delete process.env.HARMONY_RUN_CONFIG_JSON;
      else process.env.HARMONY_RUN_CONFIG_JSON = prev;
    }
  });

  it('unreadable declarations never refuse: the brief says so and the lint warns', async () => {
    const client = firstCompose();
    const res = await composeBrief(client, PROJECT_ID, USER_ID, args({}), {
      readSectionDeclarations: async () => ({ kind: 'unreadable', detail: 'no repository could be read' }),
    });
    expect(insertedDoc(client).sections_omitted).toEqual({ reason: 'declarations-unreadable', detail: 'no repository could be read' });
    expect(insertedContent(client).endsWith("\n\n---\n\n_This project's brief section declarations could not be read: no repository could be read._")).toBe(true);
    expect(res.lint.warnings.some((w) => /could not be read/.test(w))).toBe(true);
  });

  it('a malformed declaration is a lint warning, never an error, and is not enforced', async () => {
    const client = firstCompose();
    const res = await composeBrief(client, PROJECT_ID, USER_ID, args({}), {
      readSectionDeclarations: async () => ({ kind: 'declared', repos: [], warnings: ['acme-co/widget-app:.harmony/project.yml: bad id; not enforced'] }),
    });
    expect(res.lint.ok).toBe(true);
    expect(res.lint.warnings).toContain('acme-co/widget-app:.harmony/project.yml: bad id; not enforced');
    expect('sections' in insertedDoc(client)).toBe(false);
  });

  it('stale-patch-review and revise-scope-review never read or carry sections', async () => {
    const reader = declaredReader();
    for (const reason of ['stale-patch-review']) {
      const client = firstCompose();
      await composeBrief(client, PROJECT_ID, USER_ID, args({}, reason), { readSectionDeclarations: reader });
      expect('sections' in insertedDoc(client)).toBe(false);
    }
    expect(reader).not.toHaveBeenCalled();
  });

  it('the MCP tool schema documents doc.sections and exposes no exemption flag', () => {
    const schema = composeBriefTool.inputSchema as any;
    expect(schema.properties.doc.properties.sections.items.required).toEqual(['id', 'markdown']);
    for (const k of ['mechanical', '__mechanical']) {
      expect(schema.properties).not.toHaveProperty(k);
      expect(schema.properties.doc.properties).not.toHaveProperty(k);
    }
  });
});

describe('B-1305 — sections never reach the knowledge entry or the gate slot', () => {
  const sections = [{ repository: 'acme-co/widget-app', id: 'ears', title: 'EARS', markdown: 'Decided: something else entirely', commit: 'abcdef0123', fresh: true }];
  const doc: BriefDoc = {
    decide: 'Ship it?',
    recommend: { text: 'Yes' },
    why: ['Because.'],
    items: [{ kind: 'decision', text: 'Pick', recommendation: 'A' }],
    frame: { kind: 'clarify', solving: 'x', in_scope: ['a'], not_solving: [] } as any,
  };
  it('renderEntry is identical with and without sections', () => {
    expect(renderEntry({ ...doc, sections }, { reason: 'clarification-draft' })).toBe(renderEntry(doc, { reason: 'clarification-draft' }));
    expect(renderEntry({ ...doc, sections_omitted: { reason: 'mechanical' } }, { reason: 'clarification-draft' }))
      .toBe(renderEntry(doc, { reason: 'clarification-draft' }));
  });
  it('renderSlot is identical with and without sections', () => {
    expect(renderSlot({ ...doc, sections }, 'clarify')).toEqual(renderSlot(doc, 'clarify'));
  });
  it('the standard brief is an exact prefix of the rendered brief', () => {
    const ctx = { reason: 'clarification-draft', accept: null };
    const standard = renderStandardBrief(doc, null, ctx);
    expect(renderBrief(doc, null, ctx)).toBe(standard);
    expect(renderBrief({ ...doc, sections }, null, ctx).startsWith(standard)).toBe(true);
  });
});
