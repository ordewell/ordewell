import type { Server } from 'node:http';
import { Duplex } from 'node:stream';
import { markPhoneConnection } from '../security/phoneOrigin';

/** One end of a connection in memory. What is written to one end is read from the other, no faster than it is read. */
class End extends Duplex {
  private other!: End;
  /** The write waiting for the other end to want more. */
  private waiting: (() => void) | undefined;

  static pair(): [near: End, far: End] {
    const [near, far] = [new End(), new End()];
    near.other = far;
    far.other = near;
    // The server's end closing is the end of what it said, which is still read:
    // it refuses a body too large by answering and hanging up before it read it.
    far.once('close', () => {
      if (!near.destroyed) near.push(null);
      near.proceed();
    });
    // The client's end closing is a client that hung up.
    near.once('close', () => far.destroy());
    return [near, far];
  }

  private proceed(): void {
    const resume = this.waiting;
    this.waiting = undefined;
    resume?.();
  }

  override _read(): void {
    this.other.proceed();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    // Nobody reads it: gone, as bytes sent to a socket that has just closed are.
    if (this.other.destroyed || this.other.push(chunk)) done();
    else this.waiting = done;
  }

  override _final(done: () => void): void {
    if (!this.other.destroyed) this.other.push(null);
    done();
  }

  // What node's http and ws ask of a socket, which memory has no use for.
  setTimeout(): this { return this; }
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
}

/**
 * A connection to the daemon's own server that no port carries, marked as a
 * phone's (ADR-0084). A phone's requests go through it as any client's go
 * through the port: the same parser, admission, body caps and routes, with the
 * phone's rules added by the mark.
 */
export function phoneConnection(server: Server): Duplex {
  const [near, far] = End.pair();
  markPhoneConnection(far);
  server.emit('connection', far);
  return near;
}
