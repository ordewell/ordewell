import { levelFilesRepoConfig, type RepoConfigReader } from './repoConfig';

/**
 * goose's hint files, and nothing else it would load from a repository
 * (ADR-0028): the hint files goose 1.57.0 reads by default (its
 * `CONTEXT_FILE_NAMES`), in each directory from the repository root down to
 * where it starts, as the live probe ADR-0060 records saw both loaded from
 * the directory goose started in. goose takes its MCP servers from its own
 * config, never a project's, and its project skills and recipes are
 * configuration a restricted start, outside the repository, does not reach.
 */
export const GOOSE_REPO_CONFIG: RepoConfigReader = levelFilesRepoConfig(['AGENTS.md', '.goosehints']);
