// B-1536: a cold `--one-shot` leg loads a smaller conduct skill.
//
// Interactive-only material (the progress overview, the interactive pause wording, the §4c watch
// arming and poll-exit cases, the controlled-contract restatement and the out-of-scope list) moved
// from skills/harmony-conduct/SKILL.md to skills/harmony-shared/conduct-interactive.md. Every leg
// still loads SKILL.md, so the rules that are costly to miss must stay IN it. This file pins them
// there, and checks that no citation of a harmony-conduct section now dangles.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect } from 'vitest';
import { readSkill, readSharedDoc } from './skill-contract.js';

const ROOT = process.cwd();
const CONDUCT_SKILL = join(ROOT, 'skills', 'harmony-conduct', 'SKILL.md');
const INTERACTIVE = join(ROOT, 'skills', 'harmony-shared', 'conduct-interactive.md');

describe('harmony-conduct keeps its costly rules inline (B-1536)', () => {
  const body = readSkill('harmony-conduct').body;

  it('the interactive companion exists', () => {
    expect(existsSync(INTERACTIVE)).toBe(true);
  });

  it('names the companion in a read-at-start line at the top of ## Flow, scoped to non-one-shot runs', () => {
    const flow = body.indexOf('## Flow');
    const step0 = body.indexOf('### 0.');
    expect(flow).toBeGreaterThan(-1);
    expect(step0).toBeGreaterThan(flow);
    const intro = body.slice(flow, step0);
    expect(intro).toContain('skills/harmony-shared/conduct-interactive.md');
    expect(intro).toMatch(/Without `--one-shot`, read/);
    expect(intro).toMatch(/A `--one-shot` leg never\s+needs it/);
  });

  it('keeps the two-step accept / consume (§1c, consume_pending_acceptance_event)', () => {
    expect(body).toMatch(/^1c\. \*\*On EVERY leg pickup/m);
    expect(body).toContain('mcp__harmony__consume_pending_acceptance_event');
  });

  it('keeps the hard floor (contract item 3 and the consume-path floor)', () => {
    expect(body).toMatch(/^3\. \*\*The HARD FLOOR is always human, regardless of any flag or dial\.\*\*/m);
    expect(body).toContain('**Hard floor in the consume path (AC7).**');
  });

  it('keeps the incident stop (§4e-i, raise_incident)', () => {
    expect(body).toMatch(/^### 4e-i\. Incident protocol \(B-1452\)/m);
    expect(body).toContain('mcp__harmony__raise_incident');
  });

  it('keeps the leg-start breadcrumb (§0)', () => {
    expect(body).toMatch(/^### 0\. Leg start — write the conduct-session breadcrumb/m);
    expect(body).toContain('conduct breadcrumb');
  });

  it('keeps the turn-end gate (§4f)', () => {
    expect(body).toMatch(/^### 4f\. The turn-end gate/m);
  });

  it('keeps the one-shot guard at the spawn site and the one-shot exit contract', () => {
    expect(body).toContain('0. **THE ONE-SHOT GUARD (B-693)');
    expect(body).toMatch(/^### The one-shot exit contract/m);
  });

  it('keeps accept-with-remark and its consume-after-apply', () => {
    expect(body).toContain('**Accept-with-remark (B-503)');
    expect(body).toContain('mcp__harmony__consume_accept_remark');
    expect(body).toContain('**Consume-after-apply:**');
  });

  it('keeps the browser-reshape iterate (§4d)', () => {
    expect(body).toMatch(/^### 4d\. Run the LLM iterate on a browser reshape/m);
  });

  it('carries the no-client-names contract line (B-1459)', () => {
    expect(body).toContain('**No client names (B-1459).**');
    expect(body).toMatch(/Never write a client's, adopter's or pilot's name, organisation or repository/);
  });

  it('triggers accept-with-remark handling on every pickup, after the 1b/1c consume', () => {
    const trigger = body.indexOf(
      '1e. **On every pickup, after 1b and 1c, handle an unconsumed `pending_remark`',
    );
    const loop = body.indexOf('### 2. The loop');
    const step1c = body.indexOf('1c. **On EVERY leg pickup');
    const step2 = body.indexOf('2. **If the ticket is already awaiting a human decision');
    expect(trigger).toBeGreaterThan(loop);
    expect(step1c).toBeGreaterThan(-1);
    expect(trigger).toBeGreaterThan(step1c);
    expect(trigger).toBeLessThan(step2);
    const text = body.slice(trigger, step2);
    expect(text).toContain('1b');
    expect(text).toContain('1c');
    expect(text).toContain('`consume_accept_remark` after the apply');
    expect(text).toContain('payload-unrecognized');
  });

  it('keeps the §0 and §1 headings the resumed-leg continuation prompt names (B-1534)', () => {
    expect(body).toMatch(/^### 0\. /m);
    expect(body).toMatch(/^### 1\. /m);
  });
});

/** Every *.md under dir, recursively. */
function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...markdownFiles(p));
    else if (name.endsWith('.md')) out.push(p);
  }
  return out;
}

/** True when `id` names a section or numbered step in `doc`: `### <id>.`, `**<id>.`, or a `<id>.` list item. */
function resolves(doc: string, id: string): boolean {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(#{2,4} ${esc}\\.|\\*\\*${esc}\\.|${esc}\\. )`, 'm').test(doc);
}

describe('no citation of a harmony-conduct section dangles after the B-1536 move', () => {
  const skill = readFileSync(CONDUCT_SKILL, 'utf8');
  const interactive = readSharedDoc('conduct-interactive');
  const files = [...markdownFiles(join(ROOT, 'skills')), ...markdownFiles(join(ROOT, 'docs'))].filter(
    (f) => f !== CONDUCT_SKILL,
  );

  it('every "harmony-conduct … §<id>" citation resolves in SKILL.md or conduct-interactive.md', () => {
    const dangling: string[] = [];
    let seen = 0;
    for (const file of files) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const m of line.matchAll(/harmony-conduct(?!-)[^§\n]{0,60}§([0-9](?:[0-9a-z-]*[0-9a-z])?)/g)) {
          seen++;
          if (!resolves(skill, m[1]) && !resolves(interactive, m[1])) {
            dangling.push(`${relative(ROOT, file)}:${i + 1} §${m[1]}`);
          }
        }
      });
    }
    // Positive control: the scan finds the citations that exist today (e.g. the many §1c ones).
    expect(seen).toBeGreaterThan(5);
    expect(dangling).toEqual([]);
  });

  it('every "conduct-interactive.md … §<id>" citation resolves in conduct-interactive.md', () => {
    const dangling: string[] = [];
    let seen = 0;
    for (const file of [...files, CONDUCT_SKILL]) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const m of line.matchAll(/conduct-interactive\.md`?[^§\n]{0,20}§([0-9](?:[0-9a-z-]*[0-9a-z])?)/g)) {
          seen++;
          if (!resolves(interactive, m[1])) dangling.push(`${relative(ROOT, file)}:${i + 1} §${m[1]}`);
        }
      });
    }
    expect(seen).toBeGreaterThan(0);
    expect(dangling).toEqual([]);
  });
});
