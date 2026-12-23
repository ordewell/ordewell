import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planOpenLaunch, type OpenLaunchHost } from '../openLaunch';

const CMD = 'C:\\Windows\\System32\\cmd.exe';

function windows(files: string[], path = 'C:\\Windows\\System32;C:\\VS Code\\bin'): OpenLaunchHost {
  const there = new Set(files.map((file) => file.toLowerCase()));
  return { platform: 'win32', path, comSpec: CMD, exists: (file) => there.has(file.toLowerCase()) };
}

/** Names a repository can hold on Windows that mean something to cmd.exe, or once did to a quoting rule. */
const HARD_NAMES = [
  'my file.ts',
  "it's (1).ts",
  'a&calc&b.ts',
  '100% %PATH% %CD.ts',
  '^caret^&^.ts',
  'bang!PATH!.ts',
  'però 日本 ü.ts',
  'a;b,c=d.ts',
  "'; calc; '.ts",
];

describe('planOpenLaunch on Windows', () => {
  it.each(HARD_NAMES)('starts an .exe itself, with %j as one argument no shell reads', (name) => {
    const file = `C:\\work\\${name}`;
    expect(planOpenLaunch('C:\\VS Code\\Code.exe', ['--goto', `${file}:7`], windows(['C:\\VS Code\\Code.exe'])))
      .toEqual({ file: 'C:\\VS Code\\Code.exe', args: ['--goto', `${file}:7`] });
  });

  it.each(HARD_NAMES)('starts a .cmd with %j kept out of the line cmd.exe reads', (name) => {
    const file = `C:\\work\\${name}`;
    const plan = planOpenLaunch('code', ['--goto', file], windows(['C:\\VS Code\\bin\\code.cmd']));
    expect(plan.file).toBe(CMD);
    // The line is these characters whatever the file is called: each value comes from the environment, inside quotes, and is not read again.
    expect(plan.args).toEqual(['/d', '/v:off', '/s', '/c', '""%ORDEWELL_OPEN_0%" "%ORDEWELL_OPEN_1%" "%ORDEWELL_OPEN_2%""']);
    expect(plan.verbatim).toBe(true);
    expect(plan.env).toEqual({ ORDEWELL_OPEN_0: 'C:\\VS Code\\bin\\code.cmd', ORDEWELL_OPEN_1: '--goto', ORDEWELL_OPEN_2: file });
  });

  it('refuses to hand a .cmd a double quote or a line break, which would end the quoting', () => {
    const host = windows(['C:\\t\\ed.cmd']);
    for (const bad of ['a" & calc & "b', 'a\nb', 'a\rb']) {
      expect(() => planOpenLaunch('C:\\t\\ed.cmd', [bad], host), JSON.stringify(bad)).toThrow(/cannot be passed/);
    }
  });

  it('keeps an empty argument, and a trailing backslash from ending the quoting', () => {
    const plan = planOpenLaunch('C:\\t\\ed.bat', ['', 'C:\\dir\\'], windows(['C:\\t\\ed.bat']));
    expect(plan.args[4]).toBe('""%ORDEWELL_OPEN_0%" "" "%ORDEWELL_OPEN_2%""');
    expect(plan.env).toEqual({ ORDEWELL_OPEN_0: 'C:\\t\\ed.bat', ORDEWELL_OPEN_2: 'C:\\dir\\\\' });
  });

  it('finds a bare name on PATH, an .exe anywhere before a .cmd, and never in the folder it runs from', () => {
    const both = windows(['C:\\Windows\\System32\\ed.cmd', 'C:\\VS Code\\bin\\ed.exe']);
    expect(planOpenLaunch('ed', [], both).file).toBe('C:\\VS Code\\bin\\ed.exe');
    const here = windows(['ed.exe', '.\\ed.exe', 'C:\\VS Code\\bin\\ed.cmd'], '.;;C:\\VS Code\\bin');
    expect(planOpenLaunch('ed', [], here).env?.ORDEWELL_OPEN_0).toBe('C:\\VS Code\\bin\\ed.cmd');
    expect(planOpenLaunch('C:\\VS Code\\bin\\ed', [], here).env?.ORDEWELL_OPEN_0).toBe('C:\\VS Code\\bin\\ed.cmd');
  });

  it('leaves a name it cannot find as it was, so the start says which one', () => {
    expect(planOpenLaunch('nosuch', ['x'], windows([]))).toEqual({ file: 'nosuch', args: ['x'] });
  });
});

it('hands a program over as it is on macOS and Linux, where no shell stands between', () => {
  const host: OpenLaunchHost = { platform: 'darwin', path: '/usr/bin', comSpec: '', exists: () => true };
  expect(planOpenLaunch('code', ['a" & $(x).ts'], host)).toEqual({ file: 'code', args: ['a" & $(x).ts'] });
});

// A batch file is Windows' alone, so CI's Windows jobs are where cmd.exe itself is asked.
describe.skipIf(process.platform !== 'win32')('a real .cmd started by the plan', () => {
  it.each(HARD_NAMES)('is handed %j whole, and runs nothing the name says', (name) => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-open-'));
    try {
      const folder = join(dir, 'My & Editor %PATH%');
      mkdirSync(folder);
      const out = join(dir, 'got.json');
      writeFileSync(join(folder, 'fake.cjs'), `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
      writeFileSync(join(folder, 'ed.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0fake.cjs" %*\r\n`);
      const args = ['--goto', join(dir, name), ''];
      const plan = planOpenLaunch(join(folder, 'ed.cmd'), args, { platform: 'win32', path: '', comSpec: process.env.ComSpec ?? 'cmd.exe', exists: existsSync });
      const run = spawnSync(plan.file, plan.args, { env: { ...process.env, ...plan.env }, windowsVerbatimArguments: true, encoding: 'utf8' });
      expect(run.stdout + run.stderr).toBe('');
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(args);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
