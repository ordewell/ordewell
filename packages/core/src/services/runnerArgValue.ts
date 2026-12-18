/**
 * A model id or thinking effort the planner wrote reaches a runner, and on
 * several (Gemini, Qwen, Copilot, Pi, Claude Code) goes on its command line as
 * an option's value. A CLI whose parser reads a dash-leading token as an
 * option of its own (yargs: Gemini, Qwen) would take `--approval-mode=yolo`
 * as one, past the restrictions Ordewell put ahead of it.
 *
 * Two holds, as wide as the ids each place has to take. Any runner's value
 * never starts with `-` and holds no control character: no runner lists one,
 * while their ids otherwise vary (Cursor's `composer-2.5[fast=true]`, set
 * over ACP; dsh's `["openrouter-catalog","qwen/…"]`, written to its config).
 * A value put on a command line is held to the characters those runners' ids
 * use besides: Qwen lists `$runtime|openai|<id>(openai)`, which `quoteForCmd`
 * quotes for a Windows `.cmd` shim; whitespace, quotes and `%`, which cmd
 * expands even quoted, are none of them.
 */
const RUNNER_VALUE = /^(?!-)[^\p{Cc}]{1,1024}$/u;
const COMMAND_LINE_VALUE = /^[A-Za-z0-9._:/@+~[\]()$|][A-Za-z0-9._:/@+~[\]()$|-]{0,255}$/;

export type RunnerArgKind = 'model' | 'thinking effort';

const named = (kind: RunnerArgKind, value: string) => `${kind === 'model' ? 'Model' : 'Thinking effort'} ${JSON.stringify(value)}`;

/** Why a model id and its effort, either of which may be absent, cannot be handed to any runner, or `undefined` when they can. */
export function runnerValuesRefusal(model: string | undefined, effort: string | undefined): string | undefined {
  const refused = (kind: RunnerArgKind, value: string | undefined) => (value && !RUNNER_VALUE.test(value)
    ? `${named(kind, value)} cannot be passed to a runner: it may not start with "-" or hold a control character`
    : undefined);
  return refused('model', model) ?? refused('thinking effort', effort);
}

/**
 * `value` as an option's value on a runner's command line, or a throw naming
 * why it cannot be one.
 */
export function commandLineValue(kind: RunnerArgKind, value: string): string {
  if (COMMAND_LINE_VALUE.test(value)) return value;
  throw new Error(`${named(kind, value)} cannot be passed to a runner on its command line: `
    + 'use letters, digits and . _ : / @ + ~ [ ] ( ) $ | -, not starting with "-", at most 256 characters');
}
