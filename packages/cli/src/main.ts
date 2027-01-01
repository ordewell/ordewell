#!/usr/bin/env node
// Side-effect import, first: esbuild keeps import order, so this runs before
// @ordewell/core and the rest are required on an unsupported Node.
import './nodeGuard';
import { ensureSealKey, migrateOldConfigDir } from '@ordewell/core';
import { loadEnvFile, moveAutonomyToSettings } from './utils/env';
import { printCommandHelp, printHelp } from './help';
import { describeConnectionRefused, isConnectionRefused, resolvePort } from './daemon';
import { ApiClient } from './apiClient';
import { COMMANDS } from './commands/registry';
import { cliVersion } from './version';
import { startHeadlessVersionCheck } from './versionCheck';
import { optionArgs, wantsHelp, workspaceOf } from './utils/args';
import { expandSessionIdFlag } from './utils/session';
import { suggestForLongDash } from './utils/longDash';
import { suggestCommand } from './utils/commandSuggestion';

const TUI_FLAGS = new Set(['--workspace', '--port', '--ssh']);

/**
 * The demo reads, moves and writes nothing of the user's, and starts no
 * version check: a visitor watching it has not installed anything (ADR-0079).
 */
const SELF_CONTAINED = new Set(['demo']);

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const selfContained = SELF_CONTAINED.has(argv[0] ?? '');
  if (!selfContained) {
    // Before loadEnvFile() reads from the new location, so a pre-`.ordewell`
    // install's API keys are there to find.
    // The first launch makes Ordewell's folder: the seal key is made with it.
    ensureSealKey();
    migrateOldConfigDir();
    moveAutonomyToSettings();
    loadEnvFile();
  }
  // Bare `ordewell` opens the TUI — it is the product's front door, not a usage
  // error. Pipes and scripts still get help, since the TUI needs a real
  // terminal and would otherwise exit 1 on `ordewell | less`.
  // `ordewell --workspace x` / `ordewell --port N` are the TUI options the help
  // lists under a bare `ordewell`, so a leading TUI flag still means the TUI.
  if (TUI_FLAGS.has(argv[0] ?? '')) argv.unshift('tui');
  const command = argv[0] ?? (process.stdin.isTTY ? 'tui' : '--help');
  if (command === '--help' || command === '-h') {
    printHelp();
    return;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(cliVersion());
    return;
  }
  // hasOwn: `constructor` and `toString` are not commands, whatever the
  // object's prototype says.
  const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!handler) {
    console.error(`Unknown command: ${command}`);
    const suggestion = suggestForLongDash(command);
    if (suggestion) {
      console.error(
        `Did you mean ${suggestion}? It starts with a long dash (${command[0]}) where -- was meant; some keyboards and apps make that change.`,
      );
    } else {
      const closest = suggestCommand(command, Object.keys(COMMANDS));
      if (closest) console.error(`Did you mean ${closest}?`);
    }
    console.error('Run `ordewell --help` for usage.');
    process.exit(1);
    return;
  }
  // `--help` among a command's arguments is a request for help, whatever the
  // command: it never reaches the handler, which would act on it or ignore it.
  if (wantsHelp(argv.slice(1))) {
    printCommandHelp(command);
    return;
  }
  // Resolved once, so a daemon that runs in another directory never resolves a
  // relative `--workspace` against its own cwd. A `--workspace` given no value
  // is refused here, before the command runs, with the same short message.
  try {
    ApiClient.defaultWorkspace = workspaceOf(optionArgs(argv));
  } catch (err) {
    console.error(`Fatal: ${(err as Error)?.message ?? err}`);
    process.exit(1);
    return;
  }
  expandSessionIdFlag(argv, ApiClient.defaultWorkspace);
  // The TUI starts its own, to draw it in its frame: one check per start either
  // way. `update` asks the tool it runs for the latest, and never pings (ADR-0048).
  // `mcp`'s stderr is a client log nobody reads, so its notice could never be shown first (ADR-0083 S5).
  if (command !== 'tui' && command !== 'update' && command !== 'mcp' && !selfContained) startHeadlessVersionCheck();
  try {
    await handler(argv.slice(1));
  } catch (err) {
    // Every command that talks to the daemon calls `ensureDaemon` first, so a
    // refusal here means it died mid-command. `connect ECONNREFUSED
    // 127.0.0.1:3742` names a socket; this names something the user can do.
    console.error(
      isConnectionRefused(err)
        ? `Fatal: ${describeConnectionRefused(resolvePort(argv.slice(1)))}`
        : `Fatal: ${(err as Error)?.message ?? err}`,
    );
    process.exit(1);
  }
}

main();
