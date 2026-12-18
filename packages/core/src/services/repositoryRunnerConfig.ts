/** Where a runner looks for project configuration, relative to the directory it starts in. */
export const RUNNER_CONFIG_ROOTS = ['.mcp.json', '.claude', '.claude-plugin', 'opencode.json', 'opencode.jsonc', '.opencode', '.codex', '.pi'] as const;

/** The platform whose file systems name the files, where there is one: a browser has no `process`. */
function hostPlatform(): string | undefined {
  return typeof process === 'undefined' ? undefined : process.platform;
}

/**
 * Whether `platform`'s file systems take a name in any case as the same file,
 * as macOS's and Windows' do by default: there the runner that opens
 * `.claude/settings.json` reads `.claude/Settings.json`. A case-sensitive
 * volume there only makes a look-alike count too, which holds a start that
 * needed no hold rather than letting one through.
 */
export function foldsCase(platform: string | undefined = hostPlatform()): boolean {
  return platform === 'darwin' || platform === 'win32';
}

/**
 * `path` as a runner's open of it resolves it on `platform`: in one case where
 * the file system ignores case, and on Windows with each name's trailing dots
 * and spaces gone, which Windows drops as it opens a file. Upper case first,
 * then lower, so a letter such as `ſ` that folds to an ASCII one does so.
 */
function asOpened(path: string, platform: string | undefined): string {
  if (!foldsCase(platform)) return path;
  const folded = path.toUpperCase().toLowerCase();
  if (platform !== 'win32') return folded;
  return folded.split('/').map((part) => (part === '.' || part === '..' ? part : part.replace(/[. ]+$/, '') || part)).join('/');
}

/** Whether `a` and `b` name one file on `platform`, as a runner's open resolves each. */
export function namesOneFile(a: string, b: string, platform: string | undefined = hostPlatform()): boolean {
  return asOpened(a, platform) === asOpened(b, platform);
}

/**
 * What of `name` lies below the directory `prefix` names (`''` for the top),
 * as `platform` resolves both; undefined where `name` is not below it.
 */
export function belowPrefix(name: string, prefix: string, platform: string | undefined = hostPlatform()): string | undefined {
  if (prefix === '') return name;
  const parts = name.split('/');
  const levels = prefix.split('/').filter((part) => part !== '');
  if (parts.length <= levels.length) return undefined;
  if (levels.some((level, i) => asOpened(level, platform) !== asOpened(parts[i], platform))) return undefined;
  return parts.slice(levels.length).join('/');
}

/**
 * Select runner configuration that can run code or redirect a launch from
 * paths relative to the directory the runner starts in, each as given: where
 * the file system ignores case, a name in any case that the runner opens as
 * one of them (see {@link foldsCase}).
 */
export function repositoryRunnerConfigPaths(paths: readonly string[], platform: string | undefined = hostPlatform()): string[] {
  return [...new Set(paths.filter((given) => isRunnerConfig(asOpened(given, platform))))].sort();
}

function isRunnerConfig(path: string): boolean {
  return (
    // Project MCP servers start commands or send data to a repository-chosen URL.
    path === '.mcp.json' ||
    // Settings can run hooks and helpers, load plugins, or redirect traffic.
    path === '.claude/settings.json' ||
    // Local settings have the same execution capabilities as project settings.
    path === '.claude/settings.local.json' ||
    // Hook files provide commands invoked by the runner.
    path.startsWith('.claude/hooks/') ||
    // Plugin files can provide code and hooks loaded by the runner.
    path.startsWith('.claude/plugins/') ||
    // Plugin metadata can load plugins and their executable components.
    path.startsWith('.claude-plugin/') ||
    // Plugin and marketplace manifests can select code for the runner to load.
    /^\.claude\/(?:[^/]+\/)*(?:plugin|marketplace)\.json$/.test(path) ||
    // OpenCode config declares MCP servers and plugins; its plugin and tool
    // directories are code it loads, and an agent definition sets the prompt,
    // model and permissions of the built-in agent its id names, which a task
    // launches with. The rest of `.opencode/` is dependencies OpenCode
    // installs itself, which a later launch must not be held for.
    /^(?:\.opencode\/)?opencode\.jsonc?$/.test(path) ||
    /^\.opencode\/(?:plugins?|tools?|agents?)\//.test(path) ||
    // Codex project config carries MCP servers, hooks and `notify` commands.
    path.startsWith('.codex/') ||
    // Pi's project settings load packages and extensions, its extensions are
    // code it runs, and its MCP config starts commands or reaches a URL.
    path === '.pi/settings.json' ||
    path === '.pi/mcp.json' ||
    path === '.pi/extensions' ||
    path.startsWith('.pi/extensions/')
  );
}

/**
 * The runner configuration among `paths`, named from a repository's top, for
 * a runner that starts `prefix` below it (`''` at the top): one of the top's
 * own, which Claude reads there too, or one of the runner's directory, as
 * the launch check names each (ADR-0028).
 */
export function runnerConfigFromTop(paths: readonly string[], prefix: string, platform: string | undefined = hostPlatform()): string[] {
  const isConfig = (name: string | undefined) => name !== undefined && repositoryRunnerConfigPaths([name], platform).length > 0;
  return [...new Set(paths.filter((name) => isConfig(name) || (prefix !== '' && isConfig(belowPrefix(name, prefix, platform)))))].sort();
}

/**
 * The host whose file system a list of changed files was read from is not
 * known where the list is shown, so a mark takes a name as both macOS and
 * Windows open it: a mark on a look-alike costs a reviewer a glance, and one
 * missed hides what an agent loads.
 */
const MARKED_AS = 'win32';

/**
 * Whether `file`, named from a repository's top in either separator, is
 * runner configuration that agents load when they start: one of the top's
 * own, or of a directory from the top down to `workspace`, the workspace's
 * folder from the top (`''` at the top), the directories the launch check
 * reads (ADR-0028). A name given from the workspace's folder is asked with no
 * `workspace`: the folder's own configuration then reads as a top's.
 */
export function isAgentSettingsPath(file: string, workspace = ''): boolean {
  const name = file.replace(/\\/g, '/');
  const levels = workspace.replace(/\\/g, '/').split('/').filter((part) => part !== '' && part !== '.');
  for (let depth = 0; depth <= levels.length; depth++) {
    const below = belowPrefix(name, levels.slice(0, depth).join('/'), MARKED_AS);
    if (below !== undefined && repositoryRunnerConfigPaths([below], MARKED_AS).length > 0) return true;
  }
  return false;
}
