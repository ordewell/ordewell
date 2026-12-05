import { describe, expect, it } from 'vitest';
import { MCP_SURFACE_KEY, MCP_SURFACE_TOOL_NAMES } from '../surface';
import { ORDEWELL_TOOL_NAMES, MCP_CLIENT_TOOL_NAMES } from '../../harness/ordewellBinding';
import { CONNECTORS } from '../../harness/connectors';

/**
 * ADR-0083 S1: a user adds `ordewell mcp` under `ordewell-plans`, and a runner
 * that loads the user's servers must never read one of its tools as an
 * Ordewell tool. Each client joins a server key and a tool name its own way;
 * this table holds every way a runner Ordewell drives does it, as the ADR names them.
 */
const JOINS: Record<string, (key: string, tool: string) => string> = {
  'Claude Code, Codex, Qwen, Kimi': (key, tool) => `mcp__${key}__${tool}`,
  'Gemini, Antigravity': (key, tool) => `mcp_${key}_${tool}`,
  OpenCode: (key, tool) => `${key}_${tool}`,
  'Cursor, Copilot': (key, tool) => `${key}-${tool}`,
  'Cline, goose, Grok': (key, tool) => `${key}__${tool}`,
  "Cursor's call title": (key, tool) => `${key}: ${tool}`,
  slash: (key, tool) => `${key}/${tool}`,
  bare: (_key, tool) => tool,
};

/** Every name a runner calls an Ordewell tool by, and the prefix it strips to find one. */
const ordewellNames = new Set(Object.values(CONNECTORS).flatMap(({ ordewellTools }) => ORDEWELL_TOOL_NAMES.map((tool) => ordewellTools.toolName(tool))));
const prefixes = [...new Set([...Object.values(CONNECTORS).map(({ ordewellTools }) => ordewellTools.toolName('')), 'ordewell-', 'ordewell_', 'mcp__ordewell__'])].filter(Boolean);

describe('the ordewell-plans key (ADR-0083 S1)', () => {
  it('is not the injected server\'s name, nor under any prefix of it', () => {
    expect(MCP_SURFACE_KEY).toBe('ordewell-plans');
    for (const prefix of ['ordewell_', 'ordewell__']) expect(MCP_SURFACE_KEY.startsWith(prefix)).toBe(false);
  });

  it('names none of its tools as an Ordewell tool', () => {
    for (const tool of MCP_SURFACE_TOOL_NAMES) expect(ORDEWELL_TOOL_NAMES).not.toContain(tool);
  });

  for (const [client, join] of Object.entries(JOINS)) {
    it(`joined as ${client}, yields no name a runner takes for an Ordewell tool`, () => {
      for (const tool of MCP_SURFACE_TOOL_NAMES) {
        const name = join(MCP_SURFACE_KEY, tool);
        expect(ordewellNames.has(name), name).toBe(false);
        expect(MCP_CLIENT_TOOL_NAMES.isToolName(name), name).toBe(false);
        for (const prefix of prefixes) {
          if (name.startsWith(prefix)) expect(ORDEWELL_TOOL_NAMES, `${name} less ${prefix}`).not.toContain(name.slice(prefix.length));
        }
      }
    });
  }
});
