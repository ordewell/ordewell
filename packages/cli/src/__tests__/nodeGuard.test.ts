import { createRequire } from 'module';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { unsupportedNodeMessage } from '../nodeGuard';
const POSIX = (v: string) => `Ordewell needs Node 20.3 or newer; you have ${v}. Update Node, or use the standalone installer: curl -fsSL https://ordewell.ai/install.sh | sh, or the desktop app from https://ordewell.ai/download`;
const WINDOWS = (v: string) => `Ordewell needs Node 20.3 or newer; you have ${v}. Update Node (winget install OpenJS.NodeJS.LTS, or https://nodejs.org), or get the desktop app from https://ordewell.ai/download`;

const alias = createRequire(__filename)(
  resolve(__dirname, '../../../cli-alias/bin/node-guard.js'),
) as { unsupportedNodeMessage: (v: string, platform?: string) => string | null };

describe.each([
  ['cli', unsupportedNodeMessage],
  ['cli-alias', alias.unsupportedNodeMessage],
])('node guard (%s)', (_name, check) => {
  it.each(['18.19.0', '20.2.9', '16.0.0'])('rejects %s', (v) => {
    expect(check(v, 'linux')).toBe(POSIX(v));
    expect(check(v, 'darwin')).toBe(POSIX(v));
  });
  it('points Windows at winget or nodejs.org, never at curl | sh', () => {
    expect(check('18.19.0', 'win32')).toBe(WINDOWS('18.19.0'));
  });
  it.each(['20.3.0', '20.10.1', '22.0.0', '24.1.2'])('accepts %s', (v) => {
    expect(check(v)).toBeNull();
  });
});
