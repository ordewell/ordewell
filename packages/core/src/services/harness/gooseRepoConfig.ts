import * as path from 'path';
import { NO_SERVERS, readInstruction, repoLevels, repoRoot, type InstructionFile, type RepoConfigReader } from './repoConfig';

/**
 * The hint files goose 1.57.0 reads by default (its `CONTEXT_FILE_NAMES`), in
 * each directory from the repository root down to where it starts: the live
 * probe ADR-0060 records saw both loaded from the directory goose started in.
 */
const LEVEL_FILES = ['AGENTS.md', '.goosehints'];

/**
 * goose's hint files, and nothing else it would load from a repository
 * (ADR-0028): goose takes its MCP servers from its own config, never a
 * project's, and its project skills and recipes are configuration a
 * restricted start, outside the repository, does not reach.
 */
export const GOOSE_REPO_CONFIG: RepoConfigReader = {
  instructions(workspace) {
    const files: InstructionFile[] = [];
    const at = { workspace, within: repoRoot(workspace) };
    for (const dir of repoLevels(workspace)) {
      for (const name of LEVEL_FILES) readInstruction(path.join(dir, name), at, files);
    }
    return files;
  },
  projectServers: () => NO_SERVERS,
};
