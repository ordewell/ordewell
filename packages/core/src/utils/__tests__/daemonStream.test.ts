import { describe, expect, it, vi } from 'vitest';
import type {
  AccountLimitsFrame, ChildTreeFrame, RunSnapshotFrame, SessionFrame, StreamStamp,
} from '../../daemonContract';
import type { SessionMessage, SessionNotice } from '../../services/SessionMessage';
import { EMPTY_RUN } from '../../services/runView';
import { DaemonStream, type DaemonFrame } from '../daemonStream';

interface Read {
  label: string;
  position?: StreamStamp;
}

/** What a surface was handed, in order: the read it redrew from, then each frame by its number. */
class Recorder extends DaemonStream<Read> {
  readonly drawn: string[] = [];

  protected tree(frame: ChildTreeFrame): void { this.drawn.push(`tree:${frame.children.length}`); }
  protected limits(frame: AccountLimitsFrame): void { this.drawn.push(`limits:${frame.stream}/${frame.revision}`); }
  protected snapshot(frame: RunSnapshotFrame): void { this.drawn.push(`snapshot:${frame.seq}`); }
  protected broadcast(frame: SessionMessage | SessionNotice): void {
    this.drawn.push(`${frame.type}:${(frame as Partial<StreamStamp>).seq ?? '-'}`);
  }
  protected loaded(state: Read): StreamStamp | undefined {
    this.drawn.push(`read:${state.label}`);
    return state.position;
  }

  /** What a surface that loads while opening, or starts its own session, does with the base. */
  begin(whole: boolean): void { if (whole) this.assumeWhole(); }
  now(): Promise<void> { return this.reload(); }
}

function follow(...reads: Array<Read | Error>) {
  const pending: Array<(read: Read | Error) => void> = [];
  const failed = vi.fn();
  const read = vi.fn(() => new Promise<Read>((resolve, reject) => {
    pending.push((r) => (r instanceof Error ? reject(r) : resolve(r)));
  }));
  const stream = new Recorder(read, failed);
  return {
    stream,
    read,
    failed,
    feed: (...frames: DaemonFrame[]) => frames.forEach((frame) => stream.receive(frame)),
    /** Answers the oldest read still out with the next of `reads`, and lets it land. */
    answer: async () => {
      const next = reads.shift();
      if (!next) throw new Error('no read left to answer with');
      pending.shift()!(next);
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

const output = (seq: number, stream = 'd1'): SessionFrame => ({ type: 'task_output', taskId: 't1', text: String(seq), stream, seq });
const status = (seq: number, stream = 'd1'): SessionFrame => ({ type: 'status_update', tasks: [], stream, seq });
const snapshot = (seq: number, stream = 'd1'): RunSnapshotFrame => ({ type: 'run_snapshot', sessionId: 's1', view: EMPTY_RUN, stream, seq });

describe('DaemonStream', () => {
  it('draws nothing before the read it follows, then every frame held behind it', async () => {
    const got = follow({ label: 'r1' });
    got.feed({ type: 'connected', sessionId: 's1' }, snapshot(0), output(1), output(2));
    expect(got.stream.drawn).toEqual([]);
    expect(got.read).toHaveBeenCalledTimes(1);

    await got.answer();
    got.feed(output(3));

    expect(got.stream.drawn).toEqual(['read:r1', 'snapshot:0', 'task_output:1', 'task_output:2', 'task_output:3']);
  });

  it('drops what the read already accounts for, by the position it read at, and copies of it after', async () => {
    const got = follow({ label: 'r1', position: { stream: 'd1', seq: 2 } });
    got.feed(snapshot(1), output(2), output(3));

    await got.answer();
    // A second socket lagging behind repeats what the read held.
    got.feed(output(2), output(4));

    expect(got.stream.drawn).toEqual(['read:r1', 'task_output:3', 'task_output:4']);
  });

  it('keeps every held frame when the read names a position on another stream, or none', async () => {
    const got = follow({ label: 'r1', position: { stream: 'old', seq: 9 } });
    got.feed(output(1), output(2));
    await got.answer();
    expect(got.stream.drawn).toEqual(['read:r1', 'task_output:1', 'task_output:2']);
  });

  it('reads again after a gap, and goes on from what that read returned', async () => {
    const got = follow({ label: 'r1' }, { label: 'r2', position: { stream: 'd1', seq: 4 } });
    got.feed(output(1));
    await got.answer();

    // 2 never came; 4 is in the second read.
    got.feed(output(3), output(4), output(5));
    expect(got.read).toHaveBeenCalledTimes(2);
    await got.answer();

    expect(got.stream.drawn).toEqual(['read:r1', 'task_output:1', 'read:r2', 'task_output:5']);
  });

  it('reads again when a second gap opens while a read is out, since that read may predate it', async () => {
    const got = follow({ label: 'stale' }, { label: 'r2' });
    got.feed(output(1), output(5));
    expect(got.read).toHaveBeenCalledTimes(1);

    await got.answer();
    expect(got.read).toHaveBeenCalledTimes(2);
    expect(got.stream.drawn).toEqual([]);

    await got.answer();
    expect(got.stream.drawn).toEqual(['read:r2', 'task_output:1', 'task_output:5']);
  });

  it('reads again when the daemon restarted, whose numbers start over', async () => {
    const got = follow({ label: 'r1' }, { label: 'r2' });
    got.feed(output(1), output(2));
    await got.answer();

    got.feed(output(1, 'd2'));
    expect(got.read).toHaveBeenCalledTimes(2);
    await got.answer();

    expect(got.stream.drawn).toEqual(['read:r1', 'task_output:1', 'task_output:2', 'read:r2', 'task_output:1']);
  });

  it('keeps what a failed read held, and reads again at the next frame', async () => {
    const away = new Error('daemon away');
    const got = follow(away, { label: 'r2' });
    got.feed(output(1));
    await got.answer();
    expect(got.failed).toHaveBeenCalledWith(away);
    expect(got.stream.drawn).toEqual([]);

    got.feed(output(2));
    await got.answer();

    expect(got.stream.drawn).toEqual(['read:r2', 'task_output:1', 'task_output:2']);
  });

  it('drops a status a later snapshot already accounts for, and keeps what the snapshot does not cover', async () => {
    const got = follow({ label: 'r1' });
    got.feed(snapshot(3));
    await got.answer();

    got.feed(status(2), output(1));

    expect(got.stream.drawn).toEqual(['read:r1', 'snapshot:3', 'task_output:1']);
  });

  it('applies an unnumbered frame, from a daemon older than the stamp, as it comes', async () => {
    const got = follow({ label: 'r1' });
    got.feed(output(1));
    await got.answer();
    got.feed({ type: 'task_output', taskId: 't1', text: 'old' });

    expect(got.stream.drawn).toEqual(['read:r1', 'task_output:1', 'task_output:-']);
  });

  it('passes the tree and account limits on unheld, each limit revision once per daemon', () => {
    const got = follow();
    const limits = (revision: number, stream = 'd1'): AccountLimitsFrame => ({ type: 'account_limits', sessionId: 's1', limits: [], stream, revision });
    got.feed(limits(1), limits(1), limits(0), limits(2), limits(1, 'd2'));
    got.feed({ type: 'child_tree', sessionId: 's1', children: [] });

    expect(got.stream.drawn).toEqual(['limits:d1/1', 'limits:d1/2', 'limits:d2/1', 'tree:0']);
    expect(got.read).not.toHaveBeenCalled();
  });

  it('draws nothing once closed, even from a read already out', async () => {
    const got = follow({ label: 'r1' });
    got.feed(output(1));
    got.stream.close();
    await got.answer();
    got.feed(output(2));

    expect(got.stream.drawn).toEqual([]);
    expect(got.read).toHaveBeenCalledTimes(1);
  });

  it('passes frames straight through when the view was taken as whole, until a gap', async () => {
    const got = follow({ label: 'r1' });
    got.stream.begin(true);
    got.feed(output(1), output(2));
    expect(got.stream.drawn).toEqual(['task_output:1', 'task_output:2']);
    expect(got.read).not.toHaveBeenCalled();

    got.feed(output(5));
    expect(got.read).toHaveBeenCalledTimes(1);
    await got.answer();
    expect(got.stream.drawn).toEqual(['task_output:1', 'task_output:2', 'read:r1', 'task_output:5']);
  });

  it('reads on demand, holds what arrives meanwhile, and resolves once those frames are delivered', async () => {
    const got = follow({ label: 'r1', position: { stream: 'd1', seq: 1 } });
    got.stream.begin(true);
    const done = got.stream.now();
    expect(got.read).toHaveBeenCalledTimes(1);
    got.feed(snapshot(1), output(1), output(2));
    expect(got.stream.drawn).toEqual([]);

    await got.answer();
    await done;

    expect(got.stream.drawn).toEqual(['read:r1', 'task_output:2']);
  });

  it('reads again for a demand made while a read is out, since that read may predate it', async () => {
    const got = follow({ label: 'r1' }, { label: 'r2' });
    const first = got.stream.now();
    const second = got.stream.now();
    await got.answer();
    expect(got.stream.drawn).toEqual([]);
    await got.answer();
    await Promise.all([first, second]);

    expect(got.stream.drawn).toEqual(['read:r2']);
  });

  it('resolves a demand whose read failed, and one outstanding when the stream closes', async () => {
    const got = follow(new Error('daemon away'));
    const failed = got.stream.now();
    await got.answer();
    await failed;
    expect(got.failed).toHaveBeenCalledTimes(1);

    const closing = got.stream.now();
    got.stream.close();
    await closing;
    await got.stream.now();
  });

  describe('a socket that says only where it begins, for a client that reads the session itself', () => {
    const joined = (seq: number, stream = 'd1'): DaemonFrame => ({ type: 'connected', sessionId: 's1', stream, seq });

    it('reads once when nothing was told between the read and the socket', async () => {
      const got = follow({ label: 'r1', position: { stream: 'd1', seq: 2 } });
      void got.stream.now();
      got.feed(joined(2), output(3));
      await got.answer();

      expect(got.stream.drawn).toEqual(['read:r1', 'task_output:3']);
      expect(got.read).toHaveBeenCalledTimes(1);
    });

    it('draws the read it has, then reads again for what was told before the socket was there', async () => {
      const got = follow({ label: 'r1', position: { stream: 'd1', seq: 2 } }, { label: 'r2', position: { stream: 'd1', seq: 5 } });
      void got.stream.now();
      // 3 and 4 went out before this socket was there to hear them.
      got.feed(joined(4), output(5), output(6));
      await got.answer();
      expect(got.stream.drawn).toEqual(['read:r1']);
      expect(got.read).toHaveBeenCalledTimes(2);

      await got.answer();
      expect(got.stream.drawn).toEqual(['read:r1', 'read:r2', 'task_output:6']);
    });

    it('says so when the read came first and the socket after it', async () => {
      const got = follow({ label: 'r1', position: { stream: 'd1', seq: 2 } }, { label: 'r2', position: { stream: 'd1', seq: 4 } });
      void got.stream.now();
      await got.answer();
      got.feed(joined(2));
      expect(got.read).toHaveBeenCalledTimes(1);

      // 3 and 4 went to nobody, and nothing after them says so.
      got.feed(joined(4));
      expect(got.read).toHaveBeenCalledTimes(2);
      got.feed(output(5));
      await got.answer();
      expect(got.stream.drawn).toEqual(['read:r1', 'read:r2', 'task_output:5']);
    });

    it('asks once more, and not for ever, when the read is of a daemon that started since', async () => {
      const got = follow({ label: 'r1', position: { stream: 'd2', seq: 0 } }, { label: 'r2', position: { stream: 'd2', seq: 0 } });
      void got.stream.now();
      got.feed(joined(9));
      await got.answer();
      await got.answer();

      expect(got.read).toHaveBeenCalledTimes(2);
      got.feed(output(1, 'd2'));
      expect(got.stream.drawn).toEqual(['read:r1', 'read:r2', 'task_output:1']);
    });

    it('takes an older daemon\'s snapshot the same way, when the read went out beside the socket', async () => {
      const got = follow({ label: 'r1', position: { stream: 'd1', seq: 2 } }, { label: 'r2', position: { stream: 'd1', seq: 4 } });
      void got.stream.now();
      got.feed({ type: 'connected', sessionId: 's1' }, snapshot(4), output(5));
      await got.answer();
      await got.answer();

      expect(got.stream.drawn).toEqual(['read:r1', 'read:r2', 'task_output:5']);
    });
  });
});
