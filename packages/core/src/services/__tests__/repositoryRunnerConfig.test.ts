import { describe, expect, it } from 'vitest';
import { isAgentSettingsPath, repositoryRunnerConfigPaths } from '../../index';
import { isAgentSettingsPath as browserSafe } from '../../plan-utils';
import { runnerConfigFromTop } from '../repositoryRunnerConfig';

const cases: Array<[string, boolean]> = [
  ['.mcp.json', true],
  ['.claude/settings.json', true],
  ['.claude/settings.local.json', true],
  ['.claude/hooks/start.sh', true],
  ['.claude/hooks/nested/start.sh', true],
  ['.claude/plugins/example/index.js', true],
  ['.claude-plugin/plugin.json', true],
  ['.claude-plugin/nested/file.js', true],
  ['.claude/plugin.json', true],
  ['.claude/marketplace.json', true],
  ['.claude/catalog/plugin.json', true],
  ['.claude/catalog/marketplace.json', true],
  ['CLAUDE.md', false],
  ['AGENTS.md', false],
  ['.claude/CLAUDE.md', false],
  ['docs/mcp.json', false],
  ['opencode.json', true],
  ['opencode.jsonc', true],
  ['.opencode/opencode.json', true],
  ['.opencode/plugin/x.ts', true],
  ['.opencode/plugins/x.ts', true],
  ['.opencode/tool/x.ts', true],
  ['.opencode/node_modules/x/index.js', false],
  ['.opencode/package.json', false],
  ['.opencode/agent/review.md', true],
  ['.opencode/agents/build.md', true],
  ['.opencode/agents-extra/build.md', false],
  ['.codex/config.toml', true],
  ['.codex/hooks.json', true],
  ['opencode.json.bak', false],
  ['.mcp.json.bak', false],
  ['.claude/settings.json.bak', false],
  ['.claude/hooks-other/start.sh', false],
  ['.claude/plugins-extra/index.js', false],
  ['.claude-plugin-extra/plugin.json', false],
  ['.claude/catalog/not-plugin.json', false],
  ['packages/x/.claude/settings.json', false],
  ['packages/x/.mcp.json', false],
  ['.pi/settings.json', true],
  ['.pi/mcp.json', true],
  ['.pi/extensions', true],
  ['.pi/extensions/hook.ts', true],
  ['.pi/extensions-extra/hook.ts', false],
  ['.pi/extensions/nested/index.ts', true],
  ['.pi/prompts/review.md', false],
  ['.pi/settings.json.bak', false],
];

it('selects executable repository runner configuration in a changed-path list', () => {
  for (const [path, included] of cases) {
    expect(repositoryRunnerConfigPaths([path]), path).toEqual(included ? [path] : []);
  }
  expect(repositoryRunnerConfigPaths([])).toEqual([]);
  expect(repositoryRunnerConfigPaths(['.mcp.json', '.claude/settings.json', '.mcp.json']))
    .toEqual(['.claude/settings.json', '.mcp.json']);
});

describe('a file system that ignores case', () => {
  // Each opens as configuration the list above names: macOS and Windows read
  // `.claude/Settings.json` for `.claude/settings.json`.
  const variants = ['.claude/Settings.json', '.CLAUDE/SETTINGS.LOCAL.JSON', '.MCP.json', '.claude/Hooks/start.sh', '.Claude/Plugins/x/index.js',
    '.claude-PLUGIN/plugin.json', '.claude/catalog/Plugin.json', 'OpenCode.json', '.OpenCode/Agents/build.md', '.Codex/config.toml', '.PI/Settings.json',
    '.pi/Extensions', '.claude/ſettings.json'];
  // On Windows, which drops a name's trailing dots and spaces as it opens it.
  const windowsOnly = ['.claude/settings.json.', '.claude/settings.json ', '.claude./settings.json', '.claude /hooks/start.sh', '.mcp.json. .'];

  it('takes a name in any case as the configuration it opens as, on macOS and Windows, and names it as given', () => {
    for (const platform of ['darwin', 'win32']) {
      for (const path of variants) expect(repositoryRunnerConfigPaths([path], platform), `${path} on ${platform}`).toEqual([path]);
    }
    expect(repositoryRunnerConfigPaths(['.claude/Settings.json', '.mcp.json', '.claude/Settings.json'], 'darwin')).toEqual(['.claude/Settings.json', '.mcp.json']);
  });

  it('drops trailing dots and spaces from each name on Windows alone', () => {
    for (const path of windowsOnly) {
      expect(repositoryRunnerConfigPaths([path], 'win32'), `${path} on win32`).toEqual([path]);
      expect(repositoryRunnerConfigPaths([path], 'darwin'), `${path} on darwin`).toEqual([]);
    }
  });

  it('keeps names exact where the file system tells case apart', () => {
    for (const path of [...variants, ...windowsOnly]) expect(repositoryRunnerConfigPaths([path], 'linux'), path).toEqual([]);
  });

  it('names what a landing brought in any case, at the top and below a workspace prefix in another case', () => {
    const landed = ['.MCP.json', 'Packages/App/.claude/Settings.json', 'packages/app/src/.claude/settings.json', 'packages/other/.mcp.json', 'README.md'];
    expect(runnerConfigFromTop(landed, 'packages/app/', 'darwin')).toEqual(['.MCP.json', 'Packages/App/.claude/Settings.json']);
    expect(runnerConfigFromTop(['packages/app./.claude/settings.json'], 'packages/app/', 'win32')).toEqual(['packages/app./.claude/settings.json']);
    expect(runnerConfigFromTop(landed, 'packages/app/', 'linux')).toEqual([]);
  });

  it('marks agent settings in any case on any host, as a list may come from one that ignores case', () => {
    expect(isAgentSettingsPath('.claude/Settings.json')).toBe(true);
    expect(isAgentSettingsPath('.claude/settings.json.')).toBe(true);
    expect(isAgentSettingsPath('Packages\\App\\.MCP.json', 'packages/app')).toBe(true);
    expect(isAgentSettingsPath('Packages/App/src/.claude/settings.json', 'packages/app')).toBe(false);
  });

  it('still takes no look-alike for one', () => {
    for (const platform of ['darwin', 'win32']) {
      for (const [path, included] of cases) {
        expect(repositoryRunnerConfigPaths([path.toUpperCase()], platform), `${path.toUpperCase()} on ${platform}`).toEqual(included ? [path.toUpperCase()] : []);
      }
    }
  });
});

describe('isAgentSettingsPath', () => {
  it('agrees with the list on every path it judges, at the top and in either separator', () => {
    for (const [path, included] of cases) {
      expect(isAgentSettingsPath(path), path).toBe(included);
      expect(isAgentSettingsPath(path.replace(/\//g, '\\')), `${path} with backslashes`).toBe(included);
    }
  });

  it('does not take a look-alike for one', () => {
    for (const path of ['docs/.claude-notes.md', 'src/claude/settings.json', 'my.mcp.json', 'claude/settings.json', '.claude-notes.md', 'x.mcp.json', 'src/.mcp.json.d/a']) {
      expect(isAgentSettingsPath(path), path).toBe(false);
      expect(isAgentSettingsPath(path, 'src'), `${path} below src`).toBe(false);
    }
  });

  it('reads the directories from the top down to a workspace below it, and none past it', () => {
    for (const [path, included] of cases) {
      expect(isAgentSettingsPath(`packages/app/${path}`, 'packages/app'), `packages/app/${path}`).toBe(included);
      expect(isAgentSettingsPath(`packages/${path}`, 'packages/app'), `packages/${path}`).toBe(included);
      expect(isAgentSettingsPath(path, 'packages/app'), `${path} at the top`).toBe(included);
      expect(isAgentSettingsPath(`packages\\app\\${path.replace(/\//g, '\\')}`, 'packages\\app'), `${path} in Windows spelling`).toBe(included);
    }
    expect(isAgentSettingsPath('packages/app/.claude/settings.json', 'packages/app/')).toBe(true);
    expect(isAgentSettingsPath('packages/app/.claude/settings.json', './packages/app')).toBe(true);
    // Below the workspace, beside it, or with no workspace named: not a directory the check reads.
    expect(isAgentSettingsPath('packages/app/src/.claude/settings.json', 'packages/app')).toBe(false);
    expect(isAgentSettingsPath('packages/other/.mcp.json', 'packages/app')).toBe(false);
    expect(isAgentSettingsPath('packages/app/.mcp.json')).toBe(false);
    expect(isAgentSettingsPath('packages/application/.mcp.json', 'packages/app')).toBe(false);
  });

  it('is the browser-safe entry\'s too', () => {
    expect(browserSafe).toBe(isAgentSettingsPath);
  });
});
