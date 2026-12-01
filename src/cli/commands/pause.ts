// B-854: `harmony pause clear-answered --task <ticket>` — the CLI twin of the
// `clear_answered_question_pause` MCP tool. It clears only a stale flag left on a closed question;
// it cannot clear any other kind of pause.
import { Command } from 'commander';
import {
  clearAnsweredQuestionPause,
  type ClearAnsweredQuestionPauseResult,
} from '../../tools/answered-question-pause.js';
import { runCommand } from '../run-command.js';

export function formatClearAnswered(data: ClearAnsweredQuestionPauseResult): string {
  return data.cleared ? data.message : `Not cleared (${data.reason ?? 'unknown'}): ${data.message}`;
}

export function registerPauseCommands(program: Command): void {
  const pause = program.command('pause').description("A ticket's \"waiting on you\" pause (B-854)");
  pause
    .command('clear-answered')
    .description(
      "Clear a ticket's \"waiting on you\" flag when the question it names is already closed. It cannot clear any other kind of pause.",
    )
    .requiredOption('--task <task>', 'Task ID, number or visual ID')
    .action(async (opts) => {
      await runCommand(
        program.opts(),
        (ctx) => clearAnsweredQuestionPause(ctx.client, ctx.projectId, { task_id: opts.task }),
        formatClearAnswered,
      );
    });
}
