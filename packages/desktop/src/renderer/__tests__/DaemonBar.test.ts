import { describe, expect, it } from 'vitest';
import { cardFor, daemonDetail, daemonLabel } from '../DaemonBar';

describe('daemonLabel', () => {
  // A window waiting on the daemon this app is starting names that, not only "connecting" (F4).
  it('says the daemon is starting while this app starts its own, and connecting while it looks for one', () => {
    expect(daemonLabel({ state: 'connecting', port: 3742, starting: true })).toBe('Starting the daemon on :3742…');
    expect(daemonLabel({ state: 'connecting', port: 3742 })).toBe('Connecting to :3742…');
  });

  it('names a connected daemon by its version and port alone, whoever started it', () => {
    expect(daemonLabel({ state: 'connected', port: 3742, owned: true, daemon: { version: '0.14.9', contract: 1 } })).toBe('Daemon v0.14.9 · :3742');
    expect(daemonLabel({ state: 'connected', port: 3742, owned: false, daemon: { version: '0.14.9', contract: 1 } })).toBe('Daemon v0.14.9 · :3742');
    expect(daemonLabel({ state: 'connected', port: 3742, owned: true, daemon: {} })).toBe('Daemon · :3742');
  });

  it('keeps the states that need the user in the label', () => {
    expect(daemonLabel({ state: 'reconnecting', port: 3742, attempt: 2, canStart: false })).toBe('Reconnecting to :3742…');
    expect(daemonLabel({ state: 'mismatch', port: 3742, daemon: { version: '0.12.3', contract: 4 }, app: { version: '0.13.0', contract: 5 } })).toBe('Version mismatch on :3742');
    expect(daemonLabel({ state: 'failed', port: 3742, message: 'Boom.', logPath: '/tmp/daemon.log' })).toBe('Daemon failed');
  });
});

describe('daemonDetail', () => {
  it('says who started a connected daemon, for the daemon item\'s detail', () => {
    expect(daemonDetail({ state: 'connected', port: 3742, owned: true, daemon: { version: '0.14.9', contract: 1 } }))
      .toBe('Daemon v0.14.9 on 127.0.0.1:3742, started by this app');
    expect(daemonDetail({ state: 'connected', port: 3742, owned: false, daemon: { version: '0.14.9', contract: 1 } }))
      .toBe('Daemon v0.14.9 on 127.0.0.1:3742, attached: started outside this app');
  });

  it('names both versions of a mismatch', () => {
    expect(daemonDetail({ state: 'mismatch', port: 3742, daemon: { version: '0.12.3', contract: 4 }, app: { version: '0.13.0', contract: 5 } }))
      .toBe('The daemon on :3742 is v0.12.3, contract 4; this app speaks v0.13.0, contract 5');
  });
});

describe('a remote window\'s daemon (ADR-0084)', () => {
  it('names the machine, not this one\'s loopback', () => {
    expect(daemonLabel({ state: 'connecting', port: 0, host: 'devbox' })).toBe('Connecting to devbox…');
    expect(daemonLabel({ state: 'connected', port: 3742, owned: false, host: 'devbox', daemon: { version: '0.15.11', contract: 5 } })).toBe('Daemon v0.15.11 · On devbox');
    expect(daemonDetail({ state: 'connected', port: 3742, owned: false, host: 'devbox', daemon: { version: '0.15.11', contract: 5 } }))
      .toBe('Daemon v0.15.11 on devbox, port 3742, reached over ssh');
    expect(daemonLabel({ state: 'failed', port: 3742, host: 'devbox', message: 'Lost the connection to devbox.', logPath: '' })).toBe('Not connected to devbox');
  });

  it('offers only Retry when the connection is lost: nothing here starts that machine\'s daemon', () => {
    expect(cardFor({ state: 'failed', port: 3742, host: 'devbox', message: 'Lost the connection to devbox: Broken pipe', logPath: '' })).toEqual({
      tone: 'error',
      title: 'Not connected to devbox',
      body: 'Lost the connection to devbox: Broken pipe Runs there keep going.',
      actions: [{ action: 'retry', label: 'Reconnect' }],
    });
  });

  it('offers Restart daemon where restarting that machine\'s daemon is what helps', () => {
    expect(cardFor({ state: 'failed', port: 0, host: 'devbox', message: 'The daemon on devbox still runs Ordewell 0.14.0.', logPath: '', restartable: true })?.actions)
      .toEqual([{ action: 'restart', label: 'Restart daemon' }, { action: 'retry', label: 'Reconnect' }]);
  });
});

describe('a Windows machine', () => {
  it('is said to be a preview beside its name', () => {
    expect(daemonLabel({ state: 'connected', port: 3742, owned: false, host: 'winbox', preview: true, daemon: { version: '0.15.11', contract: 5 } }))
      .toBe('Daemon v0.15.11 · On winbox (preview)');
  });
});
