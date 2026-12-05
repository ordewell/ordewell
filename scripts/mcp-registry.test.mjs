// What the MCP Registry checks of a listing (ADR-0083 S1), held here so a
// release does not find it out at publish time.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const server = json('server.json');
const alias = json('packages/cli-alias/package.json');

describe('the MCP Registry listing', () => {
  it('names the server npm verifies it by', () => {
    assert.equal(server.name, 'io.github.ordewell/ordewell-plans');
    assert.equal(alias.mcpName, server.name);
  });

  it('keeps its description within the registry\'s limit', () => {
    assert.ok(server.description.length > 0 && server.description.length <= 100, `${server.description.length} characters`);
  });

  it('starts the npm package as `ordewell mcp` over stdio', () => {
    const [npm] = server.packages;
    assert.equal(server.packages.length, 1);
    assert.deepEqual([npm.registryType, npm.identifier, npm.transport.type], ['npm', alias.name, 'stdio']);
    assert.deepEqual(npm.packageArguments, [{ type: 'positional', value: 'mcp' }]);
  });
});
