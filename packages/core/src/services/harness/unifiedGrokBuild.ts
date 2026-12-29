import type { RunnerId } from '../../models/Task';
import { RUNNER_INSTALL_DOCS } from '../runnerCatalog';

/**
 * How the vendor's unified Grok CLI is told from the two CLIs it replaces,
 * under whose command names it installs. Run with a scripted model, 2.0.31
 * did not keep what restricts either CLI's planner and read-only task, so
 * those starts refuse it, and writable tasks run on it (ADR-0060, The unified
 * Grok CLI). Neither sign matches what the earlier installers
 * (https://cursor.com/install, https://x.ai/cli/install.sh) leave,
 * `cursor-agent` and `grok-<platform>`.
 */

/**
 * Whether the file a command leads to, links followed, is the unified build's.
 * https://x.ai/cli/unified/install.sh keeps it as
 * `~/.grok/downloads/agent-host-<version>-<platform>` behind
 * `~/.grok/bin/agent-host`, and points `grok` and, where nothing has the name,
 * `cursor-agent` at it.
 */
export const isUnifiedGrokFile = (name: string): boolean => /^agent-host(-\d+\.\d+\.\d+-(linux|macos)-(x86_64|aarch64))?$/.test(name);

/**
 * Whether `--version` answered as the unified build, which says
 * `grok 2.0.31 (<commit>, public <version>) [unified]` as `cursor-agent` too.
 * https://docs.grok.com/build/whats-new says "If the version starts with
 * `2.`, you're on the new CLI." The one sign on Windows, where the build is
 * copied, not linked.
 */
export const isUnifiedGrokVersion = (line: string): boolean => /^grok 2\./.test(line);

/** The refusal's words after the start it refused: the build found, and the tested one with how to install it. */
export const unifiedGrokRefusal = (runner: RunnerId, command: string, tested: string, install: string): string =>
  `\`${command}\` here is the vendor's new unified Grok Build CLI, which does not keep the limits a planner and a read-only task need. Tasks that may write can run on it. `
  + `Ordewell is tested with ${tested}. Install that CLI with ${install}, then try again. ${RUNNER_INSTALL_DOCS[runner]}`;
