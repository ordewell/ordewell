import { readdirSync } from 'fs';
import * as path from 'path';
import { NO_SERVERS, readInstruction, repoLevels, repoRoot, type InstructionFile, type RepoConfigReader } from './repoConfig';

/**
 * The project rule files Grok Build 1.0.98 reads in each directory from the
 * repository root down to where it starts (its `12-project-rules.md`), less
 * the mixed-case spellings, which name the same files on a case-insensitive
 * disk.
 */
const LEVEL_FILES = ['AGENTS.md', 'AGENT.md', 'CLAUDE.md', 'CLAUDE.local.md'];

/** Every `*.md` directly in a directory, in name order, as Grok reads a rules folder. */
function markdownIn(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return [];
  }
}

/**
 * Grok's project rules and its `.grok/rules/` folders, which a planner started
 * outside the repository does not load, read for it as text instead
 * (ADR-0028). The servers a project's `.grok/config.toml` names are not
 * offered: a planner starts in a home of its own and loads none.
 */
export const GROK_REPO_CONFIG: RepoConfigReader = {
  instructions(workspace) {
    const files: InstructionFile[] = [];
    const at = { workspace, within: repoRoot(workspace) };
    for (const dir of repoLevels(workspace)) {
      for (const name of LEVEL_FILES) readInstruction(path.join(dir, name), at, files);
      const rules = path.join(dir, '.grok', 'rules');
      for (const name of markdownIn(rules)) readInstruction(path.join(rules, name), at, files);
    }
    return files;
  },
  projectServers: () => NO_SERVERS,
};
