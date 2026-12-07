import { describe, it, expect } from 'vitest';
import { initialState, reduce } from '../reducer';
import { argCompletions, argContext, findCommand } from '../slash';
import { render } from '../render';
import { stripAnsi } from '../ansi';
import type { TuiState } from '../state';
import { lastMessage } from './chat';

function run(text: string, overrides: Partial<TuiState> = {}) {
  const base = initialState(overrides);
  const state = { ...base, editor: { ...base.editor, text, cursor: text.length } };
  return reduce(state, { type: 'key', key: { name: 'enter' } });
}

const said = (text: string, overrides: Partial<TuiState> = {}): string => lastMessage(run(text, overrides).state)?.text ?? '';

const onLinux: Partial<TuiState> = {
  workspace: '/home/ada/app',
  reachedAs: { platform: 'linux', user: 'ada', hostname: 'box', port: 3742 },
};

describe('/remote', () => {
  it.each([
    ['darwin', 'turn on Remote Login'],
    ['linux', 'sudo systemctl enable --now ssh'],
    ['win32', 'Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0'],
  ])('on %s says how to turn SSH on for this computer', (platform, step) => {
    const text = said('/remote', { ...onLinux, reachedAs: { platform, user: 'ada', hostname: 'box', port: 3742 } });
    expect(text).toContain(step);
    expect(text).toContain('Never open SSH to the internet.');
    expect(text).toContain('ordewell tui --ssh ada@box /home/ada/app');
  });

  it("shows another system's steps when asked", () => {
    expect(said('/remote macos', onLinux)).toContain('turn on Remote Login');
    expect(said('/remote windows', onLinux)).toContain('Add-WindowsCapability');
  });

  it('refuses a system it has no steps for', () => {
    expect(said('/remote plan9', onLinux)).toContain('Usage: /remote [macos|linux|windows]');
  });

  it('says ordewell tui --ssh cannot join a terminal UI with its own server yet', () => {
    expect(said('/remote', { ...onLinux, reachedAs: { platform: 'linux', user: 'ada', hostname: 'box', port: 51000 } }))
      .toContain('ordewell tui --ssh cannot yet');
  });

  it('connected over ssh, names that machine and asks nothing to be turned on', () => {
    const text = said('/remote', { ...onLinux, remoteHost: 'ada@build', reachedAs: { platform: 'darwin', user: 'me', hostname: 'laptop', port: 61000 } });
    expect(text).toContain('This folder is on ada@build, and SSH is already on there.');
    expect(text).toContain('ordewell tui --ssh ada@build /home/ada/app');
    expect(text).not.toContain('Remote Login');
  });

  it('asks the daemon for nothing', () => {
    expect(run('/remote', onLinux).effects).toEqual([]);
  });

  it('completes its argument', () => {
    expect(findCommand('remote')?.usage).toBe('/remote [macos|linux|windows]');
    expect(argCompletions('/remote ', 8, argContext(initialState()))?.values).toEqual(['macos', 'linux', 'windows']);
  });

  it('draws each command on a row of its own, to copy', () => {
    const { state } = run('/remote', { ...onLinux, rows: 60, cols: 100 });
    const rows = render(state).map((row) => stripAnsi(row).trim());
    expect(rows).toContain('sudo systemctl enable --now ssh');
    expect(rows).toContain('ordewell tui --ssh ada@box /home/ada/app');
  });
});

describe('the header of a TUI connected over ssh', () => {
  const screen = (overrides: Partial<TuiState>): string[] => render(initialState({ rows: 30, cols: 90, ...overrides })).map((row) => stripAnsi(row));

  it('names the machine and its folder on the first row', () => {
    expect(screen({ remoteHost: 'ada@box', workspace: '/srv/app' })[0].trim()).toBe('On ada@box · /srv/app');
  });

  it('says a Windows machine is a preview', () => {
    expect(screen({ remoteHost: 'ada@box', workspace: 'C:\\code\\app' })[0].trim()).toBe('On ada@box (preview) · C:\\code\\app');
  });

  it('stays while the transcript scrolls past it', () => {
    let state = initialState({ rows: 12, cols: 60, remoteHost: 'box', workspace: '/srv/app', reachedAs: onLinux.reachedAs! });
    state = reduce({ ...state, editor: { ...state.editor, text: '/remote', cursor: 7 } }, { type: 'key', key: { name: 'enter' } }).state;
    expect(stripAnsi(render(state)[0]).trim()).toBe('On box · /srv/app');
  });

  it('is not there on this computer', () => {
    expect(screen({ workspace: '/srv/app' }).join('\n')).not.toContain('On ');
  });
});
