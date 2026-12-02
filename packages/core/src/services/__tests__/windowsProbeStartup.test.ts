import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWindowsProbe } from '../windowsProbeSupervisor';

/**
 * A probe's timeout is its command's (ADR-0078): a cold Windows PowerShell can
 * take longer to start than any agent takes to answer `--version`. Run against
 * a stand-in supervisor so every host can decide when it becomes ready.
 */
const fake = vi.hoisted(() => ({ readyAfter: undefined as number | undefined }));

vi.mock('net', async (importOriginal) => {
  const { PassThrough } = await import('stream');
  const sockets = new Map<string, InstanceType<typeof PassThrough>>();
  const connect = (name: string) => {
    const socket = new PassThrough();
    sockets.set(name.slice(-3), socket);
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  };
  return { ...(await importOriginal<typeof import('net')>()), connect, sockets };
});

vi.mock('child_process', async (importOriginal) => {
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const net = await import('net') as unknown as { sockets: Map<string, InstanceType<typeof PassThrough>> };
  const spawn = () => {
    const stdout = new PassThrough();
    const stdin = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdout, stderr: new PassThrough(), stdin, ref: () => {}, unref: () => {},
      kill: () => { queueMicrotask(() => child.emit('exit', null, 'SIGTERM')); return true; },
    });
    stdin.setEncoding('utf8');
    stdin.on('data', (line: string) => {
      const [kind, id] = line.split(' ');
      if (kind === 'start') stdout.write(`listening ${id}\n`);
      if (kind !== 'run') return;
      net.sockets.get('out')?.end('1.2.3');
      net.sockets.get('err')?.end();
      stdout.write(`started ${id}\nexit ${id} 0\n`);
    });
    if (fake.readyAfter !== undefined) setTimeout(() => stdout.write('ready\n'), fake.readyAfter);
    return child;
  };
  return { ...(await importOriginal<typeof import('child_process')>()), spawn };
});

const probe = (root: string) => runWindowsProbe('claude --version', { env: {}, timeout: 8000, maxBuffer: 1024 }, { SystemRoot: root });

describe('a Windows probe while its supervisor is still starting', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not count the start against the command\'s timeout', async () => {
    fake.readyAfter = 20_000;
    const outcome = probe('C:\\Slow').catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await outcome).toEqual({ stdout: '1.2.3' });
  });

  it('gives up on a supervisor that never becomes ready', async () => {
    fake.readyAfter = undefined;
    const outcome = probe('C:\\Hung').catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await outcome).toBe('Windows discovery cleanup could not be set up: PowerShell was not ready after 60000ms');
  });
});
