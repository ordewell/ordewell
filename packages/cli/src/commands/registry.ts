import { handlePlan } from './plan';
import { handlePlans } from './plans';
import { handleRun } from './run';
import { handleStatus } from './status';
import { handleReport } from './report';
import { handleStop } from './stop';
import { handleResumeRun } from './resume-run';
import { handleWeb } from './web';
import { handleModels } from './models';
import { handleSetup } from './setup';
import { handleSkills } from './skills';
import { handleAllowlist } from './allowlist';
import { handleMarkComplete, handleSkip, handleUncomplete } from './mark-complete';
import { handleRevert } from './revert';
import { handleRunTask, handleForceStart, handleRetry, handleCancel, handleContinue, handleCheckpoint } from './task-control';
import { handleAddTask } from './add-task';
import { handleRemoveTask } from './remove-task';
import { handleSessions } from './sessions';
import { handleCompact, handleFork, handleResend, handleRewind } from './conversation';
import { handleHandoff } from './handoff';
import { handleLeftovers } from './leftovers';
import { handleMerge } from './merge';
import { handleDecisions } from './decisions';
import { handlePlanner, handlePlannerEffort } from './planner';
import { handleModel } from './model';
import { handleParallel } from './parallel';
import { handleTraces } from './traces';
import { handleAutomerge, handleAutorun, handleConnectors, handleDelegation, handleSupervisor, handleTrailer } from './runSettings';
import { containersOffered } from '@ordewell/core';
import { handleContainers } from './containers';
import { handleKey } from './key';
import { handleAccounts } from './accounts';
import { handlePair } from './pair';
import { handleAuto, handleRefresh, handleRunners } from './runners';
import { handleApprove } from './approve';
import {
  handleTaskDeps, handleTaskEffort, handleTaskMode, handleTaskModel, handleTaskOps, handleTaskRunner, handleTaskSkills,
} from './task-assign';
import { handleUpdate } from './update';
import { handleDemo } from './demo';
import { handleMcp } from './mcp';
import { handleTui } from '../tui';

/**
 * The command surface. Feature-parity contract with the TUI's `SLASH_COMMANDS`:
 * anything reachable from a slash command is reachable from here, under the
 * same name, so `ordewell --help` and `/help` describe one product. The
 * exceptions are the TUI-only commands listed in `__tests__/parity.test.ts`,
 * each with the shell command that stands in for it or the reason none does,
 * and starting a plan, which is `plan --goal` here and typing the goal
 * there. `__tests__/parity.test.ts` holds the two lists to each other.
 */
export const COMMANDS: Record<string, (args: string[]) => Promise<void> | void> = {
  allowlist: handleAllowlist,
  web: handleWeb,
  plan: handlePlan,
  run: handleRun,
  approve: handleApprove,
  decisions: handleDecisions,
  plans: handlePlans,
  status: handleStatus,
  report: handleReport,
  stop: handleStop,
  'resume-run': handleResumeRun,
  // An alias for `stop --server`: without the injected flag, handleStop takes
  // its no-argument branch and stops the last session instead of the daemon.
  'stop-server': (args) => handleStop(['--server', ...args]),
  models: handleModels,
  model: handleModel,
  planner: handlePlanner,
  'planner-effort': handlePlannerEffort,
  parallel: handleParallel,
  traces: handleTraces,
  key: handleKey,
  accounts: handleAccounts,
  pair: handlePair,
  runners: handleRunners,
  auto: handleAuto,
  supervisor: handleSupervisor,
  automerge: handleAutomerge,
  trailer: handleTrailer,
  connectors: handleConnectors,
  autorun: handleAutorun,
  // Its daemon says whether it offers delegation (ADR-0055 D21), and the command asks it;
  // this shell's ORDEWELL_DELEGATION counts for nothing here, --help included.
  delegation: handleDelegation,
  // Only a checkout that asks for them gets them (ADR-0059 L5).
  ...(containersOffered() ? { containers: handleContainers } : {}),
  refresh: handleRefresh,
  setup: handleSetup,
  skills: handleSkills,
  'mark-complete': handleMarkComplete,
  complete: handleMarkComplete,
  uncomplete: handleUncomplete,
  revert: handleRevert,
  skip: handleSkip,
  'run-task': handleRunTask,
  'force-start': handleForceStart,
  'retry': handleRetry,
  'cancel': handleCancel,
  continue: handleContinue,
  checkpoint: handleCheckpoint,
  'add-task': handleAddTask,
  'remove-task': handleRemoveTask,
  'task-runner': handleTaskRunner,
  'task-model': handleTaskModel,
  'task-effort': handleTaskEffort,
  'task-mode': handleTaskMode,
  'task-deps': handleTaskDeps,
  'task-skills': handleTaskSkills,
  'task-ops': handleTaskOps,
  'sessions': handleSessions,
  fork: handleFork,
  compact: handleCompact,
  rewind: handleRewind,
  resend: handleResend,
  merge: handleMerge,
  handoff: handleHandoff,
  leftovers: handleLeftovers,
  update: handleUpdate,
  demo: handleDemo,
  mcp: handleMcp,
  tui: handleTui,
};
