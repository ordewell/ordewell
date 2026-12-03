import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { CLINE_PROFILE } from '../harness/clineProfile';
import { COPILOT_CLI_PROFILE } from '../harness/copilotProfile';
import { CURSOR_AGENT_PROFILE } from '../harness/cursorProfile';
import { ANTIGRAVITY_CLI_PROFILE } from '../harness/antigravityProfile';
import { GEMINI_CLI_PROFILE } from '../harness/geminiProfile';
import { GOOSE_PROFILE } from '../harness/gooseProfile';
import { DEEPSEEK_HARNESS_PROFILE } from '../harness/deepseekHarnessProfile';
import { GROK_BUILD_PROFILE } from '../harness/grokProfile';
import { KIMI_CODE_PROFILE } from '../harness/kimiProfile';
import { QWEN_CODE_PROFILE } from '../harness/qwenProfile';
import { RUNNER_LABELS } from '../runnerCatalog';

const ADR = join(__dirname, '../../../../../docs/adr');
const read = (file: string) => readFileSync(join(ADR, file), 'utf8');

/** Every ACP runner whose profile claims the planner role (ADR-0060, R3), by the label people see. */
const PLANNERS = [COPILOT_CLI_PROFILE, QWEN_CODE_PROFILE, CLINE_PROFILE, GEMINI_CLI_PROFILE, CURSOR_AGENT_PROFILE, GOOSE_PROFILE, ANTIGRAVITY_CLI_PROFILE, DEEPSEEK_HARNESS_PROFILE, GROK_BUILD_PROFILE, KIMI_CODE_PROFILE]
  .filter((profile) => profile.roles?.plans === true)
  .map((profile) => RUNNER_LABELS[profile.manifest.name]);

/** The text from the line starting with `start` up to the next line matching `end`. */
function section(text: string, start: string, end: RegExp): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const rest = text.slice(from + start.length);
  const to = rest.search(end);
  return to < 0 ? rest : rest.slice(0, to);
}

/** Markdown prose with its line breaks folded, so a name wrapped across lines still reads as one. */
const prose = (text: string) => text.replace(/\s+/g, ' ');

// The supporting ADRs list the ACP planners by name; a profile that comes to
// plan must be named in each, with its controls in ADR-0028's matrix.
describe('the ADRs that list the ACP planners', () => {
  it('include every planning profile', () => {
    expect(PLANNERS).toContain('goose');
    const envelope = prose(section(read('planner-envelope/0026-one-envelope-for-every-planner.md'), '- **An ACP runner** plans', /\n- \*\*/));
    const scope = prose(section(read('runners/0022-ordewell-mcp-server.md'), '- **Task runners and the coding-agent planners (S1).**', /\n- \*\*/));
    const matrix = section(read('planner-envelope/0028-planners-never-run-repository-config.md'), '| runner | item | can | planner launch |', /\n\n/);
    const rows = matrix.split('\n').map((line) => line.split('|')[1]?.trim()).filter(Boolean);
    for (const label of PLANNERS) {
      expect(envelope, `ADR-0026 names ${label}`).toContain(label);
      expect(scope, `ADR-0022 S1 names ${label}`).toContain(label);
      expect(rows.some((row) => label.endsWith(row)), `ADR-0028 matrix has a ${label} row`).toBe(true);
    }
  });
});
