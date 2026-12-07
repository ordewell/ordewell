import type { RunnerId } from '../../models/Task';
import { RUNNER_INSTALL_DOCS } from '../runnerCatalog';

/**
 * How the vendor's unified Grok CLI is told from the two CLIs it replaces,
 * under whose command names it installs. Ordewell was never run on it, so a
 * planner and a read-only task refuse it (ADR-0060, R3). Both signs are the
 * vendor's own, read on 2026-12-07; neither matches what the earlier
 * installers (https://cursor.com/install, https://x.ai/cli/install.sh) leave,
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
 * Whether `grok --version` answered as the unified build. The installer reads
 * that answer as `grok X.Y.Z (<commit>)`, and https://docs.grok.com/build/whats-new
 * says "If the version starts with `2.`, you're on the new CLI." The one sign
 * on Windows, where the installer copies the build over `grok.exe`.
 */
export const isUnifiedGrokVersion = (line: string): boolean => /^grok 2\./.test(line);

/** The refusal's words after the start it refused: the build found, and the tested one with how to install it. */
export const unifiedGrokRefusal = (runner: RunnerId, command: string, tested: string, install: string): string =>
  `\`${command}\` here is the vendor's new unified Grok Build CLI, which is not tested with Ordewell yet. `
  + `Ordewell is tested with ${tested}. Install that CLI with ${install}, then try again. ${RUNNER_INSTALL_DOCS[runner]}`;
