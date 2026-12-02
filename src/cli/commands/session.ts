// B-1527: `harmony session ...` — the node accessor the worker scripts (container/entrypoint.sh's
// cross-conduction resume, container/provision.sh's B-772 guard block) call before passing
// --resume: measure the prior session's context in tokens and compare it with the run's ceiling.
//
// Deliberately NOT wired through runCommand: both subcommands are best effort and ALWAYS exit 0.
// `resume-guard` prints `resume` on any internal failure, so a broken guard never blocks a resume
// that would have happened before B-1527; `skip-note` reports a failed post on stderr only.

import { Command } from 'commander';
import { getResumeCeilingFromEnv } from '../../config/run-config.js';
import { measureSessionContext, type SessionContextResult } from '../../tools/session-context.js';
import { addComment } from '../../tools/comments.js';
import { getAuthenticatedContext } from '../auth.js';

export type ResumePath = 'same-conduction' | 'cross-conduction';

function normalizePath(p: string | undefined): ResumePath {
  return p === 'cross-conduction' ? 'cross-conduction' : 'same-conduction';
}

function describeMeasurement(m: SessionContextResult): string {
  if (m.status === 'measured') return `${m.tokens} tokens`;
  if (m.status === 'compacted') {
    const parts: string[] = [];
    if (m.preTokens !== undefined) parts.push(`pre ${m.preTokens}`);
    if (m.postTokens !== undefined) parts.push(`post ${m.postTokens}`);
    return parts.length ? `compacted (${parts.join(', ')} tokens)` : 'compacted';
  }
  return `unmeasured (${m.reason})`;
}

/** Round to the nearest thousand and render as `<n>K` (480123 → 480K). */
export function formatKTokens(n: number): string {
  return `${Math.round(n / 1000)}K`;
}

export function skipNoteText(opts: {
  path: ResumePath;
  tokens: number;
  ceiling: number;
  source: 'default' | 'run-override';
}): string {
  const src = opts.source === 'run-override' ? 'run override' : 'default';
  return (
    `Session resume skipped (${opts.path}): the prior session's context was ${formatKTokens(opts.tokens)} tokens, ` +
    `over the ${formatKTokens(opts.ceiling)} ceiling (${src}). This leg started fresh from the ticket.`
  );
}

export function registerSessionCommands(program: Command): void {
  const session = program
    .command('session')
    .description(
      'Worker-side session-resume accessors (B-1527): the context-ceiling guard and its ticket note.',
    );

  session
    .command('resume-guard')
    .description(
      'Measure a prior session file\'s context in tokens and compare it with the run\'s ceiling. ' +
        'Prints "resume" or "skip <tokens> <ceiling> <source>"; always exits 0.',
    )
    .argument('<file>', 'Path to the prior session JSONL')
    .option('--path <kind>', 'same-conduction | cross-conduction', 'same-conduction')
    .action((file: string, opts: { path?: string }) => {
      const path = normalizePath(opts.path);
      try {
        const ceiling = getResumeCeilingFromEnv();
        const m = measureSessionContext(file);
        const skip = m.status === 'measured' && m.tokens > ceiling.tokens;
        const warning = ceiling.warning ? `; warning: ${ceiling.warning}` : '';
        process.stderr.write(
          `B-1527 resume-guard (${path}): prior session ${describeMeasurement(m)}, ceiling ${ceiling.tokens} (${ceiling.source})` +
            `${warning} — ${skip ? 'skip (start fresh)' : 'resume'}\n`,
        );
        if (skip && m.status === 'measured') {
          console.log(`skip ${m.tokens} ${ceiling.tokens} ${ceiling.source}`);
        } else {
          console.log('resume');
        }
      } catch (err) {
        process.stderr.write(
          `B-1527 resume-guard (${path}): internal error (${(err as Error)?.message ?? 'unknown'}) — resume\n`,
        );
        console.log('resume');
      }
      process.exit(0);
    });

  session
    .command('skip-note')
    .description('Post the one ticket comment that says a session resume was skipped (best effort; exits 0).')
    .requiredOption('--ticket <id>', 'Ticket (B-123)')
    .requiredOption('--tokens <n>', 'Measured context tokens')
    .requiredOption('--ceiling <n>', 'Ceiling tokens')
    .option('--source <source>', 'default | run-override', 'default')
    .option('--path <kind>', 'same-conduction | cross-conduction', 'same-conduction')
    .action(
      async (opts: { ticket: string; tokens: string; ceiling: string; source?: string; path?: string }) => {
        try {
          const tokens = Number(opts.tokens);
          const ceiling = Number(opts.ceiling);
          if (!Number.isFinite(tokens) || !Number.isFinite(ceiling)) {
            throw new Error(`--tokens/--ceiling must be numbers (got ${opts.tokens} / ${opts.ceiling})`);
          }
          const content = skipNoteText({
            path: normalizePath(opts.path),
            tokens,
            ceiling,
            source: opts.source === 'run-override' ? 'run-override' : 'default',
          });
          const ctx = await getAuthenticatedContext();
          await addComment(ctx.client, ctx.projectId, ctx.userId, { task_id: opts.ticket, content });
          process.stderr.write(`B-1527 skip-note: commented on ${opts.ticket}\n`);
        } catch (err) {
          process.stderr.write(
            `B-1527 skip-note: could not comment on ${opts.ticket} (${(err as Error)?.message ?? 'unknown'}) — continuing\n`,
          );
        }
        process.exit(0);
      },
    );
}
