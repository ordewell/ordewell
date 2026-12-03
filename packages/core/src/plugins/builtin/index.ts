import type { RunnerManifest } from '../types';
import { CLAUDE_CODE_MANIFEST } from './claude-code.manifest';
import { CODEX_MANIFEST } from './codex.manifest';
import { OPENCODE_MANIFEST } from './opencode.manifest';
import { PI_MANIFEST } from './pi.manifest';
import { COPILOT_CLI_MANIFEST } from './copilot-cli.manifest';
import { QWEN_CODE_MANIFEST } from './qwen.manifest';
import { CLINE_MANIFEST } from './cline.manifest';
import { GEMINI_CLI_MANIFEST } from './gemini-cli.manifest';
import { CURSOR_AGENT_MANIFEST } from './cursor-agent.manifest';
import { GOOSE_MANIFEST } from './goose.manifest';
import { ANTIGRAVITY_CLI_MANIFEST } from './antigravity-cli.manifest';
import { DEEPSEEK_HARNESS_MANIFEST } from './deepseek-harness.manifest';
import { GROK_BUILD_MANIFEST } from './grok-build.manifest';
import { KIMI_CODE_MANIFEST } from './kimi-code.manifest';
import { ORDEWELL_MANIFESTS } from './ordewell.manifest';

/**
 * The built-in runners, by manifest. With a runner's entry in `CONNECTORS`,
 * this is the whole of declaring one: the runner list, the harness planners
 * and model discovery all read it. Insertion order is picker order on every
 * surface: the coding agents, then the built-in runner's one per provider.
 */
export const BUILTIN_MANIFESTS: readonly RunnerManifest[] = [
  CLAUDE_CODE_MANIFEST,
  CODEX_MANIFEST,
  OPENCODE_MANIFEST,
  PI_MANIFEST,
  COPILOT_CLI_MANIFEST,
  QWEN_CODE_MANIFEST,
  CLINE_MANIFEST,
  GEMINI_CLI_MANIFEST,
  CURSOR_AGENT_MANIFEST,
  GOOSE_MANIFEST,
  ANTIGRAVITY_CLI_MANIFEST,
  DEEPSEEK_HARNESS_MANIFEST,
  GROK_BUILD_MANIFEST,
  KIMI_CODE_MANIFEST,
  ...ORDEWELL_MANIFESTS,
];
