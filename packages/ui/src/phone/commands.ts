import { ALL_SLASH_COMMANDS, resolveSlashAlias, SLASH_COMMANDS, type SlashCommandSpec } from '../shared/slashCommands';

/*
 * Ordewell's own commands on the phone, each in one of three groups by its
 * name (the test holds them to every command there is). None asks the
 * computer for more than the app's own screens do (routes.ts).
 */

/** What works in the chat as it does on the computer, with its line in the list. */
export const WORKS_ON_PHONE: Readonly<Record<string, string>> = {
  compact: 'Condense this conversation into a summary',
  refresh: 'Look again for the models on the computer',
  help: 'Show all commands',
};

/** What has a screen of its own on the phone, which it opens. */
export const OPENS_ON_PHONE: Readonly<Record<string, string>> = {
  planner: 'Pick the planner, its model and its effort',
  settings: 'Open the settings of this session',
  inbox: 'Show what needs you',
  sessions: 'Go to the list of sessions',
  new: 'Start another session; this one goes on',
};

/** What is the computer's own to do, or would need a call the app has not got, with the sentence that answers it. */
export const NOT_ON_PHONE: Readonly<Record<string, string>> = {
  login: 'Sign in on the computer: a phone cannot.',
  'key-set': 'API keys are set on the computer, not from a phone.',
  allowlist: 'Which models the planner may use is set on the computer.',
  fork: 'Fork a conversation on the computer: the copy then shows in the list of sessions.',
  rewind: 'Rewind a conversation on the computer: the copy then shows in the list of sessions.',
};

const wordOf = (command: string): string => command.trim().slice(1).split(/\s+/)[0]!.toLowerCase();

/** The name a command goes by in the groups: its alias's target. */
export const phoneCommand = (command: string): string => resolveSlashAlias(`/${wordOf(command)}`).slice(1);

/** Whether the command is all that was typed. */
export const isBareCommand = (text: string): boolean => !/\s\S/.test(text.trim());

const HERE: Readonly<Record<string, string>> = { ...WORKS_ON_PHONE, ...OPENS_ON_PHONE };

/** What `/` offers in the chat, as the computer lists it: an alias after its target. */
export const PHONE_COMMANDS: readonly SlashCommandSpec[] = ALL_SLASH_COMMANDS.flatMap((command) => {
  const detail = HERE[phoneCommand(command.label)];
  return detail === undefined ? [] : [{ label: command.label, insertText: command.insertText, detail }];
});

/** What `/` offers before there is a session: the choice of who plans and runs it. */
export const GOAL_COMMANDS: readonly SlashCommandSpec[] = SLASH_COMMANDS.flatMap(({ label, insertText }) => {
  const detail = { planner: OPENS_ON_PHONE.planner, settings: 'Pick the planner and the runners' }[phoneCommand(label)];
  return detail === undefined ? [] : [{ label, insertText, detail }];
});

/** The sentence for a command typed where it does nothing: `where` it does, for one the phone has. */
export function answerTo(command: string, where: string): string {
  return NOT_ON_PHONE[phoneCommand(command)] ?? `/${wordOf(command)} works ${where}.`;
}
