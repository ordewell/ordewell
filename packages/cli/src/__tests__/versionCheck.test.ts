import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { startVersionCheck, type PingFetch } from '@ordewell/core';
import { fakeSea } from '@ordewell/core/testing';
import { startCliVersionCheck, startHeadlessVersionCheck } from '../versionCheck';
import { cliVersion } from '../version';

describe('the CLI version check (ADR-0048)', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'ordewell-cli-version-check-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  const npmCopy = { sea: { sea: null, realpath: (p: string) => p }, entry: join(sep, 'usr', 'lib', 'node_modules', 'ordewell', 'bin', 'ordewell.js') };
  const answering = (latest: string, urls: string[] = []): PingFetch => async (url) => {
    urls.push(url);
    return { status: 200, text: async () => JSON.stringify({ latest }) };
  };

  it('writes the notice on the first start and the update line on a later one, and sends the CLI version', async () => {
    const urls: string[] = [];
    const fetch = answering('999.0.0', urls);
    const stderr: string[] = [];
    const write = { onNotice: (line: string) => stderr.push(line), onUpdate: (line: string) => stderr.push(line) };

    await startCliVersionCheck(write, { stateDir, env: {}, fetch }, npmCopy).settled();
    expect(stderr).toEqual([expect.stringMatching(/^Ordewell checks for a new version once a day/)]);
    expect(urls).toEqual([]);

    const check = startCliVersionCheck(write, { stateDir, env: {}, fetch }, npmCopy);
    await check.settled();
    check.stop();
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get('v')).toBe(cliVersion());
    expect(stderr[1]).toBe(`Ordewell 999.0.0 is out (you have ${cliVersion()}) — run \`ordewell update\``);
  });

  /** A machine that saw the notice and last checked three days ago. */
  const remember = (state: Record<string, unknown> = {}): void => {
    const at = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(join(stateDir, 'version-check.json'), JSON.stringify({ installId: '3f0c1d9e-0000-4000-8000-000000000000', installIdAt: at, noticeShownAt: at, ...state }));
  };

  const here = { sea: null, realpath: (p: string) => p };
  const sourceCopy = { sea: here, entry: join(sep, 'home', 'me', 'ordewell', 'packages', 'cli', 'dist', 'main.js') };

  it.each([
    ['a Homebrew binary', { sea: { sea: fakeSea('1.0.0'), execPath: '/opt/homebrew/Cellar/ordewell/1.0.0/bin/ordewell', realpath: (p: string) => p } }, 'run `ordewell update`'],
    ['an installer binary', { sea: { sea: fakeSea('1.0.0'), execPath: '/home/me/.local/bin/ordewell', realpath: (p: string) => p } }, 'run `ordewell update`'],
    ['a global npm install', npmCopy, 'run `ordewell update`'],
    ['a global install of @ordewell/cli', { sea: here, entry: join(sep, 'usr', 'lib', 'node_modules', '@ordewell', 'cli', 'bin', 'ordewell.js') }, 'run `ordewell update`'],
    ['an npx run', { sea: here, entry: join(sep, 'home', 'me', '.npm', '_npx', '0a1b', 'node_modules', 'ordewell', 'bin', 'ordewell.js') }, '`npx ordewell@latest` runs it'],
    ['a Nix install', { sea: here, entry: '/nix/store/0c1f9zq2-ordewell-0.20.0/lib/ordewell/packages/cli/dist/main.js' }, 'update it with `nix profile upgrade ordewell` or `nix flake update ordewell`'],
  ])('counts %s and tells it how to update', async (_, copy, how) => {
    remember();
    const urls: string[] = [];
    const lines: string[] = [];
    const write = { onNotice: (line: string) => lines.push(line), onUpdate: (line: string) => lines.push(line) };

    const check = startCliVersionCheck(write, { stateDir, env: {}, fetch: answering('999.0.0', urls) }, copy);
    await check.settled();
    check.stop();

    expect(urls).toEqual([expect.stringMatching(/^https:\/\/ordewell\.ai\/api\/v1\/ping\?v=[^&]+&id=3f0c1d9e-0000-4000-8000-000000000000$/)]);
    expect(lines).toEqual([expect.stringMatching(new RegExp(`^Ordewell 999\\.0\\.0 is out \\(you have [^)]+\\) — ${how.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))]);
  });

  it('sends nothing from a source checkout, which an installed copy’s answer still tells to pull and rebuild', async () => {
    const urls: string[] = [];
    const lines: string[] = [];
    const write = { onNotice: (line: string) => lines.push(line), onUpdate: (line: string) => lines.push(line) };
    const start = async () => {
      const check = startCliVersionCheck(write, { stateDir, env: {}, fetch: answering('999.0.0', urls) }, sourceCopy);
      await check.settled();
      check.stop();
    };

    await start();
    expect(lines).toEqual([]);

    remember({ latest: '999.0.0' });
    await start();
    expect(lines).toEqual([`Ordewell 999.0.0 is out (you have ${cliVersion()}) — pull and rebuild this checkout`]);
    expect(urls).toEqual([]);
  });

  describe('for a headless command', () => {
    function terminal(isTTY: boolean) {
      const written: string[] = [];
      return { stderr: { isTTY, write: (text: string) => written.push(text) }, written };
    }

    async function start(stderr: { isTTY: boolean; write: (text: string) => unknown }, now = Date.now()) {
      const check = startHeadlessVersionCheck(stderr, { stateDir, env: {}, fetch: answering('999.0.0'), now: () => now }, npmCopy);
      await check.settled();
      check.stop();
    }

    it('writes the update line to a terminal at most once a day', async () => {
      const { stderr, written } = terminal(true);
      const now = Date.now();

      await start(stderr, now);
      await start(stderr, now + 60_000);
      await start(stderr, now + 2 * 60_000);
      await start(stderr, now + 25 * 60 * 60_000);

      expect(written).toEqual([
        expect.stringMatching(/^Ordewell checks for a new version once a day/),
        `Ordewell 999.0.0 is out (you have ${cliVersion()}) — run \`ordewell update\`\n`,
        `Ordewell 999.0.0 is out (you have ${cliVersion()}) — run \`ordewell update\`\n`,
      ]);
    });

    it('writes no update line to stderr that is not a terminal, and keeps the day for one that is', async () => {
      const piped = terminal(false);
      const now = Date.now();
      await start(piped.stderr, now);
      await start(piped.stderr, now + 60_000);

      expect(piped.written).toEqual([expect.stringMatching(/^Ordewell checks for a new version once a day/)]);

      const tty = terminal(true);
      await start(tty.stderr, now + 2 * 60_000);
      expect(tty.written).toEqual([`Ordewell 999.0.0 is out (you have ${cliVersion()}) — run \`ordewell update\`\n`]);
    });

    it('writes the line for a version an earlier answer remembered, sending nothing within the day', async () => {
      const now = new Date().toISOString();
      remember({ lastCheckAt: now, latest: '999.0.0', latestAt: now });
      const urls: string[] = [];
      const { stderr, written } = terminal(true);

      const check = startHeadlessVersionCheck(stderr, { stateDir, env: {}, fetch: answering('999.0.0', urls) }, npmCopy);
      await check.settled();
      check.stop();

      expect(written).toEqual([`Ordewell 999.0.0 is out (you have ${cliVersion()}) — run \`ordewell update\`\n`]);
      expect(urls).toEqual([]);
    });

    it('writes the line though the TUI named it today and a newer copy on the machine has since pinged', async () => {
      remember({ lastCheckAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString() });
      const tui = startCliVersionCheck({ onNotice: () => {}, onUpdate: () => {} }, { stateDir, env: {}, fetch: answering('999.0.0') }, npmCopy);
      await tui.settled();
      tui.stop();
      // That copy is on 999.0.0 already; its answer names nothing newer for it, and must not unsay it for this one.
      const newer = startVersionCheck({ version: '999.0.0', onNotice: () => {}, stateDir, env: {}, now: () => Date.now() + 25 * 60 * 60_000, fetch: answering('999.0.0') });
      await newer.settled();
      newer.stop();

      const { stderr, written } = terminal(true);
      await start(stderr, Date.now() + 26 * 60 * 60_000);

      expect(written).toEqual([`Ordewell 999.0.0 is out (you have ${cliVersion()}) — run \`ordewell update\`\n`]);
    });

    it.each([
      ['ORDEWELL_NO_VERSION_CHECK', '1'],
      ['ORDEWELL_NO_VERSION_CHECK', 'yes'],
      ['DO_NOT_TRACK', '1'],
      ['DO_NOT_TRACK', 'true'],
    ])('writes nothing and sends nothing with %s=%s', async (name, value) => {
      const now = new Date().toISOString();
      remember({ lastCheckAt: new Date(0).toISOString(), latest: '999.0.0', latestAt: now });
      const urls: string[] = [];
      const { stderr, written } = terminal(true);

      const check = startHeadlessVersionCheck(stderr, { stateDir, env: { [name]: value }, fetch: answering('999.0.0', urls) }, npmCopy);
      await check.settled();
      check.stop();

      expect(written).toEqual([]);
      expect(urls).toEqual([]);
    });

    it('never writes to stdout', async () => {
      const stdout = vi.spyOn(process.stdout, 'write');
      try {
        const now = Date.now();
        await start(terminal(true).stderr, now);
        await start(terminal(true).stderr, now + 60_000);
        expect(stdout).not.toHaveBeenCalled();
      } finally {
        stdout.mockRestore();
      }
    });
  });

  it('is off under the test environment, which must never reach the network', () => {
    expect(process.env.ORDEWELL_NO_VERSION_CHECK).toBe('1');
    const stderr: string[] = [];
    startCliVersionCheck({ onNotice: (line) => stderr.push(line), onUpdate: (line) => stderr.push(line) }, { stateDir }).stop();
    expect(stderr).toEqual([]);
  });
});
