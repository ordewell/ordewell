import { globalEnvFile, readEnvFile, writeEnvFileVars } from '../utils/globalEnvFile';
import { parseAutonomyFlag } from './ModeResolver';
import { SettingsService } from './SettingsService';

const AUTONOMY_KEY = 'ORDEWELL_AUTONOMOUS_MODE';

/**
 * The autonomy level moved from `.env` to the settings file (ADR-0030). Run
 * before the file is loaded into an environment, by the CLI and the daemon
 * alike: a line left there would load as an environment override and hide
 * every later `/settings` change. The settings file's own value wins; an
 * older install's line fills it once, and goes either way.
 */
export function moveAutonomyToSettings(filePath: string = globalEnvFile()): void {
  const value = readEnvFile(filePath)[AUTONOMY_KEY];
  if (value === undefined) return;
  const settings = new SettingsService();
  if (settings.getAll().autonomousMode === undefined) {
    const level = parseAutonomyFlag(value);
    if (level !== undefined) settings.setAutonomousMode(level);
  }
  try {
    writeEnvFileVars(filePath, { [AUTONOMY_KEY]: undefined });
  } catch (err) {
    console.error(`Could not write to ${filePath}: ${(err as Error).message}`);
  }
}
