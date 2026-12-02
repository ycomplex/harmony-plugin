// B-1535: the conduct skill's size is reported and capped.
//
// Every conduct leg loads skills/harmony-conduct/SKILL.md in full, so its size is a cost paid on
// every leg. This test reads the file's size at test time, prints it next to the ceiling (so the
// number is visible in every CI log), and fails when the file grows past the ceiling.
//
// The ceiling was set at the file's size on main when this test landed (157,675 bytes, main at
// 2b605af, plugin 0.17.73). It is LOWERED by the ticket that moves material out of the skill (B-1536), and by any
// later change that shrinks the file. It is never raised without a stated reason: a change that
// needs the skill to grow must raise CONDUCT_SKILL_MAX_BYTES in the same pull request and say why
// in the pull request description.
//
// B-1536: lowered to 127,216 bytes after moving interactive-only text to
// skills/harmony-shared/conduct-interactive.md; was 157,675. Then set to 127,624 bytes (+408) in the
// same ticket's fix round: the pending_remark pickup trigger moved from 1a-ii to 1e (after the 1b/1c
// consume it depends on) and gained the rule for a leg whose 1c did not complete.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

const SKILL_PATH = join(process.cwd(), 'skills', 'harmony-conduct', 'SKILL.md');

/** The most bytes skills/harmony-conduct/SKILL.md may hold. Lower it when the file shrinks. */
const CONDUCT_SKILL_MAX_BYTES = 127_624;

describe('harmony-conduct SKILL.md size', () => {
  it('reports its size and stays within the ceiling', () => {
    const size = statSync(SKILL_PATH).size;
    console.log(
      `harmony-conduct SKILL.md size: ${size} bytes (ceiling ${CONDUCT_SKILL_MAX_BYTES} bytes, ` +
        `${CONDUCT_SKILL_MAX_BYTES - size} bytes of headroom)`,
    );
    expect(
      size,
      `skills/harmony-conduct/SKILL.md is ${size} bytes, past its ${CONDUCT_SKILL_MAX_BYTES}-byte ceiling. ` +
        'Move material out of the skill, or raise CONDUCT_SKILL_MAX_BYTES with a stated reason (B-1535).',
    ).toBeLessThanOrEqual(CONDUCT_SKILL_MAX_BYTES);
  });
});
