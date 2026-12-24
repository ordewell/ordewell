import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * Where Ordewell keeps machine-global data (settings, daemon tokens, caches,
 * credentials). A single home for everything not tied to a project directory,
 * so per-project state in `.ordewell/` and global state never collide.
 */
export function globalDataDir(): string {
  return path.join(os.homedir(), '.ordewell');
}

/**
 * The model allowlist, remembered planner models and enabled runners are shared
 * across processes by default. `ORDEWELL_SETTINGS_PATH` lets independent runs
 * use separate files: otherwise a write in one run would change another's
 * settings when `getAll()` detects the new mtime.
 */
export function getSettingsPath(): string {
  const override = process.env.ORDEWELL_SETTINGS_PATH;
  if (override && override.trim()) return override.trim();
  return path.join(globalDataDir(), 'settings.json');
}

let migrated = false;

/**
 * One-time lift of a pre-`.ordewell` install's files into the new location.
 * Each file/dir is checked independently — old exists, new doesn't — rather
 * than gating the whole thing on "new dir doesn't exist yet". A machine that
 * migrated `settings.json` under an earlier release already has `globalDataDir()`
 * on disk, which would otherwise permanently skip lifting anything added to
 * this list later (`.env` did exactly that: real API keys stranded in the old
 * dir because the settings.json move had already made the new dir exist).
 *
 * Best-effort: a home it cannot write (read-only, full disk) must not take the
 * CLI down before `--help`, and the old file stays where it is.
 */
export function migrateOldConfigDir(): void {
  if (migrated) return;
  migrated = true;

  const oldDir = path.join(os.homedir(), '.config', 'ordewell');
  if (!fs.existsSync(oldDir)) return;
  const newDir = globalDataDir();

  const liftFile = (name: string): void => {
    const oldFile = path.join(oldDir, name);
    const newFile = path.join(newDir, name);
    if (!fs.existsSync(oldFile) || fs.existsSync(newFile)) return;
    try {
      fs.mkdirSync(newDir, { recursive: true });
      fs.copyFileSync(oldFile, newFile);
    } catch (err) {
      console.warn(`Could not move ${oldFile} to ${newFile}: ${String(err)}`);
    }
  };

  liftFile('settings.json');
  liftFile('.env');
}
