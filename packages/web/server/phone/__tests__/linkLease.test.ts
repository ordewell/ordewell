import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeDir } from '@ordewell/core/testing';
import { LINK_STALE_MS, LinkLease, linkHolder } from '../linkLease';

describe('which daemon holds the relay link', () => {
  let home: string;
  let dir: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ordewell-lease-'));
    dir = join(home, 'e2e');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await removeDir(home);
  });

  it('is one of them, until it lets go', () => {
    const [first, second] = [new LinkLease(dir, 'wss://one.example'), new LinkLease(dir, 'wss://two.example')];
    expect(first.take()).toBe(true);
    expect(second.take()).toBe(false);
    expect(first.take()).toBe(true);
    expect(linkHolder(dir)).toMatchObject({ pid: process.pid, relay: 'wss://one.example', link: 'off' });

    second.release();
    expect(second.take()).toBe(false);
    first.release();
    expect(linkHolder(dir)).toBeUndefined();
    expect(second.take()).toBe(true);
  });

  it('is another once its process is gone, or it stopped beating', () => {
    // No process has this pid: past what any platform gives out.
    expect(new LinkLease(dir, 'wss://gone.example', 2 ** 30).take()).toBe(true);
    const next = new LinkLease(dir, 'wss://next.example');
    expect(next.take()).toBe(true);

    const later = Date.now() + LINK_STALE_MS + 1;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect(new LinkLease(dir, 'wss://last.example').take()).toBe(true);
    // The one that stalled wakes, and learns it lost the link.
    vi.restoreAllMocks();
    expect(next.take()).toBe(false);
  });

  it('goes from a daemon that is on it by the switch to one whose user named a relay, and never back', () => {
    const [bySwitch, named] = [new LinkLease(dir, 'wss://official.example', process.pid, true), new LinkLease(dir, 'wss://mine.example')];
    expect(bySwitch.take()).toBe(true);
    expect(new LinkLease(dir, 'wss://official.example', process.pid, true).take()).toBe(false);
    expect(bySwitch.lost()).toBe(false);
    expect(named.take()).toBe(true);
    expect(bySwitch.lost()).toBe(true);
    expect(bySwitch.take()).toBe(false);
    expect(new LinkLease(dir, 'wss://other.example').take()).toBe(false);
    expect(linkHolder(dir)).toMatchObject({ relay: 'wss://mine.example' });
  });

  it('is nobody while the file says nothing a daemon wrote', () => {
    const lease = new LinkLease(dir, 'wss://one.example');
    lease.take();
    for (const text of ['', '{', '[]', 'null', '{"v":2}', JSON.stringify({ v: 1, host: 'x', pid: process.pid, relay: 'r', link: 'odd', heartbeatAt: new Date().toISOString() })]) {
      writeFileSync(join(dir, 'link.json'), text);
      expect(linkHolder(dir), text).toBeUndefined();
    }
    expect(lease.take()).toBe(true);
  });

  it('says how the link stands, from its holder alone', () => {
    const [holder, other] = [new LinkLease(dir, 'wss://one.example'), new LinkLease(dir, 'wss://two.example')];
    holder.take();
    holder.say({ link: 'connected' });
    other.say({ link: 'off' });
    expect(linkHolder(dir)?.link).toBe('connected');
    const written = readFileSync(join(dir, 'link.json'), 'utf8');
    holder.say({ link: 'connected' });
    expect(readFileSync(join(dir, 'link.json'), 'utf8')).toBe(written);
  });

  it.skipIf(process.platform === 'win32')('is readable by its owner alone (file modes are POSIX)', () => {
    new LinkLease(dir, 'wss://one.example').take();
    expect(statSync(join(dir, 'link.json')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});
