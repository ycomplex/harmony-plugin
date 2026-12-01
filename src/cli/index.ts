import { registerQueueCommand } from './commands/queue.js';
import { registerWaitCommands } from './commands/wait.js';
import { registerAwaitCommands } from './commands/await.js';
import { createRequire } from 'node:module';
import { Command } from 'commander';
import { registerAuthCommands } from './commands/auth.js';
import { registerFigmaCommands } from './commands/figma.js';

const require = createRequire(import.meta.url);
// Resolve at runtime from this plugin copy, in both src/cli and the bundled dist/bin CLI.
const { version } = require('../../.claude-plugin/plugin.json');
import { registerTaskCommands } from './commands/tasks.js';
import { registerQueryCommand } from './commands/query.js';
import { registerCommentCommands } from './commands/comments.js';
import { registerProjectCommands } from './commands/project.js';
import { registerMemberCommands } from './commands/members.js';
import { registerActivityCommand } from './commands/activity.js';
import { registerWorkflowTransitionsCommand } from './commands/workflow-transitions.js';
import { registerEpicCommands } from './commands/epics.js';
import { registerLabelCommands } from './commands/labels.js';
import { registerMilestoneCommands } from './commands/milestones.js';
import { registerCycleCommands } from './commands/cycles.js';
import { registerChecklistCommands } from './commands/checklist.js';
import { registerAcceptanceCriteriaCommands } from './commands/acceptance-criteria.js';
import { registerCriteriaCommands } from './commands/criteria.js';
import { registerDependencyCommands } from './commands/dependencies.js';
import { registerTestCaseCommands } from './commands/test-cases.js';
import { registerBulkCommands } from './commands/bulk.js';
import { registerKnowledgeCommands } from './commands/knowledge.js';
import { registerSubtaskCommands } from './commands/subtasks.js';
import { registerBriefCommands } from './commands/briefs.js';
import { registerConductCommand } from './commands/conduct.js';
import { registerConfigCommands } from './commands/config.js';
import { registerDownloadCommands } from './commands/download.js';
import { registerConductorCommands } from './commands/conductor-config.js';
import { registerConductorLogsCommand } from './commands/conductor-logs.js';
import { registerModelCommands } from './commands/model.js';
import { registerSessionCommands } from './commands/session.js';
import { registerAgentCommands } from './commands/agent.js';
import { registerLegCostCommands } from './commands/leg-cost.js';
import { registerLegOutputCommands } from './commands/leg-output.js';
import { registerGatesCommands } from './commands/gates.js';
import { registerNotifyCommands } from './commands/notify.js';
import { registerDoctorCommands } from './commands/doctor.js';
import { registerRecordCommand } from './commands/record.js';
import { registerFasttrackCommands } from './commands/fasttrack.js';
import { registerConductionsCommands } from './commands/conductions.js';
import { registerDesignCommands } from './commands/design.js';
import { registerWatchCommands } from './commands/watch.js';
import { registerIncidentCommands } from './commands/incident.js';
import { registerPauseCommands } from './commands/pause.js';

const program = new Command();

program
  .name('harmony')
  .description('Harmony project management CLI')
  .version(version)
  .option('--json', 'Output results as JSON', false);

registerAuthCommands(program);
registerFigmaCommands(program);
registerTaskCommands(program);
registerWaitCommands(program);
registerIncidentCommands(program);
registerPauseCommands(program);
registerAwaitCommands(program);
registerDesignCommands(program);
registerQueryCommand(program);
registerQueueCommand(program);
registerCommentCommands(program);
registerProjectCommands(program);
registerMemberCommands(program);
registerActivityCommand(program);
registerWorkflowTransitionsCommand(program);
registerEpicCommands(program);
registerLabelCommands(program);
registerMilestoneCommands(program);
registerCycleCommands(program);
registerChecklistCommands(program);
registerAcceptanceCriteriaCommands(program);
registerCriteriaCommands(program);
registerDependencyCommands(program);
registerTestCaseCommands(program);
registerBulkCommands(program);
registerKnowledgeCommands(program);
registerSubtaskCommands(program);
registerBriefCommands(program);
registerConductCommand(program);
registerConfigCommands(program);
registerDownloadCommands(program);
registerConductorCommands(program);
registerConductorLogsCommand(program);
registerModelCommands(program);
registerSessionCommands(program);
registerAgentCommands(program);
registerLegCostCommands(program);
registerLegOutputCommands(program);
registerGatesCommands(program);
registerNotifyCommands(program);
registerDoctorCommands(program);
registerRecordCommand(program);
registerFasttrackCommands(program);
registerConductionsCommands(program);
registerWatchCommands(program);

program.parse();
