const PREFIX = 'mcp__';

export interface McpToolName {
  server: string;
  tool: string;
}

/** An MCP call as its approval names it: `tool` and `server` are its own where the runner says which they are. */
export interface McpCall {
  scope: string;
  tool?: string;
  server?: string;
}

/** The readings of a call's full name: the one that ends in the tool's own name when its server is known, or else every one. */
export function calledMcpTools(call: McpCall): McpToolName[] {
  const names = mcpToolNames(call.scope);
  const known = call.server === undefined ? undefined : names.find((name) => name.tool === call.tool);
  return known ? [known] : names;
}

/**
 * Every server and tool an `mcp__<server>__<tool>` name can stand for. Either
 * part may hold `__` itself, so `mcp__q__b__c` is `b__c` of the server `q` as
 * much as `c` of `q__b`; the shortest server comes first. None for a name that
 * is not of that form.
 */
export function mcpToolNames(name: string): McpToolName[] {
  if (!name.startsWith(PREFIX)) return [];
  const rest = name.slice(PREFIX.length);
  const names: McpToolName[] = [];
  for (let at = rest.indexOf('__', 1); at !== -1 && at + 2 < rest.length; at = rest.indexOf('__', at + 1)) {
    names.push({ server: rest.slice(0, at), tool: rest.slice(at + 2) });
  }
  return names;
}

/**
 * The allowlist entry that covers this call alone: its full name, with a `*`
 * for a `_` where the name could be split in a second place, since such an
 * entry covers nothing as it stands. Undefined when nothing says whose tool it is.
 */
export function mcpAllowlistEntry(call: McpCall): string | undefined {
  if (mcpToolNames(call.scope).length < 2) return call.scope;
  const called = calledMcpTools(call);
  if (called.length !== 1) return undefined;
  const [{ server, tool }] = called;
  return `${PREFIX}${server.replace(/__/g, '_*').replace(/_$/, '*')}__${tool.replace(/^_/, '*').replace(/__/g, '_*')}`;
}
