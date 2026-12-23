import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { planOpenLaunch, type OpenLaunchHost } from '@ordewell/core';

export function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function thisHost(): OpenLaunchHost {
  return { platform: process.platform, path: process.env.PATH ?? '', comSpec: process.env.ComSpec || 'cmd.exe', exists: isFile };
}

/** A program that is going to fail (an app `open` cannot find, a broken install) has done so by then. */
const WATCH_MS = 1_000;

/**
 * Starts a program that outlives this app. Rejects when it cannot start or,
 * unless `watch` is false, when it stops at once with an error.
 */
export function launchDetached(program: string, args: string[], { watch = true }: { watch?: boolean } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const plan = planOpenLaunch(program, args, thisHost());
    const child = spawn(plan.file, plan.args, {
      stdio: 'ignore',
      ...(plan.env ? { env: { ...process.env, ...plan.env } } : {}),
      // cmd.exe is a console program: hidden rather than detached, or a window of its own would flash up.
      ...(plan.verbatim ? { windowsVerbatimArguments: true, windowsHide: true } : { detached: true }),
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      if (!watch) { resolve(); return; }
      const settled = setTimeout(resolve, WATCH_MS);
      child.once('exit', (code, signal) => {
        clearTimeout(settled);
        if (code) reject(new Error(`it stopped at once with exit code ${code}`));
        else if (signal) reject(new Error(`it stopped at once with signal ${signal}`));
        else resolve();
      });
    });
  });
}
