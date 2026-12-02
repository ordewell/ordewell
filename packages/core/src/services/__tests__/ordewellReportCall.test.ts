import { describe, expect, it } from 'vitest';
import { TASK_COMPLETE_TOOL } from '../mcp';
import { isOrdewellReportCall } from '../harness/ordewellReportCall';
import { CLAUDE_ORDEWELL } from '../harness/claudeOrdewell';
import { CODEX_ORDEWELL } from '../harness/codexOrdewell';
import { PI_ORDEWELL } from '../harness/piOrdewell';
import { OPENCODE_ORDEWELL } from '../harness/openCodeOrdewell';
import { COPILOT_CLI_PROFILE } from '../harness/copilotProfile';
import { CLINE_PROFILE } from '../harness/clineProfile';

/** Ordewell's report tool, told from another server's by the server and the tool together (ADR-0081, the review of #31, F1). */
describe('isOrdewellReportCall', () => {
  // The runners whose log names a call by the name their binding gives the tool.
  it.each([
    ['Claude Code', CLAUDE_ORDEWELL.toolName(TASK_COMPLETE_TOOL)],
    ['Codex', CODEX_ORDEWELL.toolName(TASK_COMPLETE_TOOL)],
    ['Pi', PI_ORDEWELL.toolName(TASK_COMPLETE_TOOL)],
    ['OpenCode', OPENCODE_ORDEWELL.toolName(TASK_COMPLETE_TOOL)],
    ['Copilot', COPILOT_CLI_PROFILE.toolName!(TASK_COMPLETE_TOOL)],
    ['Cline', CLINE_PROFILE.toolName!(TASK_COMPLETE_TOOL)],
  ])('knows %s\'s name for it, %s', (_runner, name) => {
    expect(isOrdewellReportCall({ name, id: 'c1', args: '{}' })).toBe(true);
  });

  it.each([
    'mcp__other__task_complete', 'foo__task_complete', 'task_complete', 'xtask_complete', 'mcp__ordewell__task_completed',
    'mcp__ordewellx__task_complete', 'other_task_complete', 'other-task_complete', 'other: task_complete', 'MCP: tool',
  ])('takes %s for another tool', (name) => {
    expect(isOrdewellReportCall({ name, id: 'c1', args: '{"providerIdentifier":"other","toolName":"task_complete"}' })).toBe(false);
  });

  it('takes Cursor\'s or Gemini\'s call of another tool of Ordewell\'s server for no report', () => {
    expect(isOrdewellReportCall({ name: 'MCP: tool', id: 'c1', args: '{"providerIdentifier":"ordewell","toolName":"run_command","args":{}}' })).toBe(false);
    expect(isOrdewellReportCall({ name: 'run_command(command: ls)', id: 'mcp_ordewell_run_command__call_1', args: '{}' })).toBe(false);
  });

  it('reads no arguments a Cursor call did not leave as an object', () => {
    expect(isOrdewellReportCall({ name: 'MCP: tool', id: 'c1', args: 'not json' })).toBe(false);
    expect(isOrdewellReportCall({ name: 'MCP: tool', id: 'c1', args: 'null' })).toBe(false);
  });
});
