import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

type Setting = { scope?: string; description?: string };
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')) as {
  capabilities: { untrustedWorkspaces: { description: string } };
  contributes: { configuration: { properties: Record<string, Setting> } };
};
const properties = manifest.contributes.configuration.properties;

describe('settings a folder cannot set', () => {
  it.each(['ordewell.worktreeSetupCommand', 'ordewell.worktreeIsolation'])('%s is a machine setting, read from user settings only', (key) => {
    expect(properties[key].scope).toBe('machine');
    expect(properties[key].description).toMatch(/user setting/i);
  });

  it.each(['ordewell.apiKey', 'ordewell.openAiApiKey', 'ordewell.openaiCompatibleBaseUrl'])('%s is an application setting', (key) => {
    expect(properties[key].scope).toBe('application');
  });

  it('says in the trust notice that the setup command comes from user settings', () => {
    expect(manifest.capabilities.untrustedWorkspaces.description).toMatch(/user settings/i);
  });
});
