import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/*
 * The page the iOS app ships: the app's CI job has no npm (ios/README.md), so
 * whether it builds, and holds everything it needs, is proved here.
 */

const PACKAGE = resolve(__dirname, '../../..');
let out: string;

describe('the iOS app\'s session page', () => {
  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), 'ordewell-phone-page-'));
    execFileSync(process.execPath, [require.resolve('tsup/dist/cli-default.js'), '--config', 'tsup.phone.config.ts'], {
      cwd: PACKAGE, env: { ...process.env, ORDEWELL_PHONE_OUT: out }, stdio: 'pipe',
    });
  }, 60_000);
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('is one script and one stylesheet that ask for nothing else', () => {
    expect(readdirSync(out).sort()).toEqual(['session.css', 'session.js']);
    const style = readFileSync(join(out, 'session.css'), 'utf8');
    expect(style).not.toMatch(/@import|url\(\s*["']?(?!data:|#)/i);
    const script = readFileSync(join(out, 'session.js'), 'utf8');
    // Another chunk or a Node module would be asked for at run time, where nothing answers.
    expect(script).not.toMatch(/\bimport\(|\brequire\(["']/);
  });
});
