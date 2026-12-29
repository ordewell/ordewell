import { describe, it, expect } from 'vitest';
import { COMMANDS } from '../registry';
import { COMMAND_ALIASES, SLASH_COMMANDS } from '../../tui/slash';

/**
 * The two command surfaces are one product. This test is the contract: a slash
 * command added to the TUI without a subcommand of the same name fails here,
 * rather than being discovered by a user who learned the TUI first.
 *
 * The exemptions are listed rather than pattern-matched, so adding to them is a
 * deliberate act with a reason attached.
 */
const TUI_ONLY: Record<string, string> = {
  help: '`ordewell --help`, which is not a subcommand',
  quit: 'nothing to exit — a CLI command has already returned',
  new: 'every `ordewell plan` already starts a fresh session',
  delete: '`ordewell sessions delete <id>`',
  settings: 'a stepped panel over the headless `ordewell auto`, `supervisor`, `automerge`, `trailer`, `autorun`, `connectors`, `delegation` and `parallel` commands',
  open: 'it opens a task\'s view in the full-screen terminal; a shell has no view to switch to, and `ordewell checkpoint` answers from one',
  inbox: 'it lists what the run waits on from the full-screen terminal\'s live run view and answers in place; each answer is already a headless command (`ordewell retry`, `skip`, `checkpoint`, `merge`)',
  mouse: 'it configures the full-screen terminal, which only the TUI holds (ORDEWELL_TUI_MOUSE persists it)',
  login: 'it hands the full-screen terminal to the coding agent\'s own login command; on a shell, run that command directly',
  'key-set': '`ordewell key set <provider>`, the same words; its old name `/key` is the subcommand\'s',
  feedback: 'it opens, in a browser, the page the full-screen terminal\'s first-run notice offers (ADR-0075); a headless command opens no browser, and the README links the same page',
  remote: 'it says how to reach the session on screen from another machine, and lists and disconnects the machines on it (ADR-0084 M9); from a shell there is no such session, and `ordewell --help` names `ordewell tui --ssh`',
  star: 'it opens, in a browser, the page the full-screen terminal\'s first-run notice offers (ADR-0075); a headless command opens no browser, and the README links the same page',
};

/** CLI-only commands: a daemon, a wizard or a catalog has no slash equivalent, or the TUI's `/settings` and `/planner` panels cover it. */
const CLI_ONLY = [
  'web', 'setup', 'models', 'skills', 'tui', 'status', 'report',
  'stop-server', 'run-task', 'mark-complete', 'plan',
  // The headless form of the `/settings` panel's rows.
  'auto', 'supervisor', 'automerge', 'trailer', 'autorun', 'connectors', 'delegation', 'parallel', 'traces',
  // The headless form of `/planner`'s model and effort steps.
  'model', 'planner-effort',
  // A checkout's own setup, for the daemon's Docker; a task's container is not a thing to manage from a run.
  'containers',
  // The headless form of the plan pane's keys (R o e M D K O, d), which replaced these slash commands.
  'remove-task', 'task-runner', 'task-model', 'task-effort', 'task-mode', 'task-deps', 'task-skills', 'task-ops',
  // A scripted run in a throwaway repository, for someone with no coding agent yet; the TUI already has one.
  'demo',
  // Runner accounts (ADR-0082): the user's sign-ins, kept by the daemon; the TUI's own screen for them is its next step.
  'accounts',
  // Phones (ADR-0088): the computer's own list, which no session holds; it draws a code the full-screen terminal has no room for.
  'pair',
  // An MCP client's way in (ADR-0083): it serves JSON-RPC over stdio, and a terminal user has the TUI.
  'mcp',
  // Read-only list of what earlier runs left: the TUI shows a count in its sweep notice and points here or to Desktop's Left over list.
  'leftovers',
];

describe('CLI ↔ TUI command parity', () => {
  it('has no terminal command on either surface', () => {
    expect(Object.keys(COMMANDS)).not.toContain('terminal');
    expect(SLASH_COMMANDS.map((command) => command.name)).not.toContain('terminal');
  });

  it.each(SLASH_COMMANDS.filter((c) => !(c.name in TUI_ONLY)).map((c) => c.name))(
    'exposes /%s as a subcommand',
    (name) => {
      expect(Object.keys(COMMANDS)).toContain(name);
    },
  );

  it('exempts only commands that have a stated CLI equivalent', () => {
    for (const [name, reason] of Object.entries(TUI_ONLY)) {
      expect(SLASH_COMMANDS.map((c) => c.name)).toContain(name);
      expect(reason).toBeTruthy();
    }
  });

  it('has no subcommand missing from the TUI beyond the listed CLI-only ones', () => {
    // A deprecated alias is still a slash command, so the CLI command of the same old name has its counterpart.
    const slash = new Set([...SLASH_COMMANDS.map((c) => c.name), ...COMMAND_ALIASES.map((a) => a.name)]);
    const unexplained = Object.keys(COMMANDS).filter((name) => !slash.has(name) && !CLI_ONLY.includes(name));
    expect(unexplained).toEqual([]);
  });
});
