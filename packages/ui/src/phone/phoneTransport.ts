import type { DaemonCallResult, DaemonTransport, LostKind, StreamEvent } from '../host/daemonTransport';
import type { PhoneBridge, PhoneCallAnswer, PhoneEvents, PhoneSessionStart } from './bridge';
import { isSessionRoute } from './routes';

/** A socket the stream's channel lost, as a browser codes one that closed with no word. */
const BROKEN = 1006;

/**
 * The session host's daemon through the app (ADR-0090): a call by its route's
 * id, and the session's own socket or a child plan's. The app puts each on
 * its encrypted channel, so no key, address or socket is ever here. One page
 * shows one session, and a stream of another is never opened.
 */
export class PhoneTransport implements DaemonTransport {
  private readonly streams = new Map<number, (event: StreamEvent) => void>();
  private readonly statusListeners = new Set<(status: { state: string }) => void>();
  private readonly uploads = new Map<string, (share: number) => void>();
  private lastStream = 0;
  private broken = 0;
  private there: boolean;

  constructor(private readonly bridge: PhoneBridge, private readonly session: PhoneSessionStart) {
    this.there = session.connected;
  }

  /** Whether the computer can be asked now. */
  get connected(): boolean {
    return this.there;
  }

  readonly onConnected = (changed: () => void): (() => void) => this.onStatus(changed);

  /** What the app calls. */
  readonly events: Pick<PhoneEvents, 'status' | 'frame' | 'closed' | 'uploaded'> = {
    uploaded: (file, share) => this.uploads.get(file)?.(share),
    status: (connected) => {
      if (connected === this.connected) return;
      this.there = connected;
      for (const listener of [...this.statusListeners]) listener({ state: connected ? 'connected' : 'away' });
    },
    frame: (stream, text) => {
      const listener = this.streams.get(stream);
      if (!listener) return;
      const frame = parsed(text);
      if (frame !== undefined) listener({ kind: 'frame', frame });
    },
    closed: (stream, code, reason) => this.end(stream, code, reason),
  };

  /** Loads of the session in a row that got no answer, the connection having gone or the answer being too large. */
  get lostLoads(): number {
    return this.broken;
  }

  async call(route: string, params?: Readonly<Record<string, string>>, body?: unknown): Promise<DaemonCallResult> {
    const answer = await this.ask(route, params, body);
    // What is read once the chat is there keeps nothing from opening.
    if (route === 'sessions.load' && (params?.part === undefined || (params.part === 'chat' && params.before === undefined))) {
      if (answer.ok || answer.lost === undefined) this.broken = 0;
      else if (answer.lost === 'unanswered') this.broken += 1;
    }
    return answer;
  }

  private async ask(route: string, params?: Readonly<Record<string, string>>, body?: unknown): Promise<DaemonCallResult> {
    if (!isSessionRoute(route)) return { ok: false, error: 'That is done on the computer, not from this phone.' };
    let answer;
    try {
      answer = await this.bridge.call(route, params ? { ...params } : undefined, body === undefined ? undefined : JSON.stringify(body));
    } catch {
      return { ok: false, error: 'This phone does not send that.' };
    }
    return this.read(answer);
  }

  /** Uploads a file the app holds to the session; `sent` hears how much of it has gone. */
  async upload<T>(file: string, sent: (share: number) => void): Promise<{ ok: true; data: T } | { ok: false; error: string; lost?: LostKind }> {
    this.uploads.set(file, sent);
    try {
      const result = this.read(await this.bridge.uploadFile(file));
      return result.ok ? { ok: true, data: result.data as T } : result;
    } catch {
      return { ok: false, error: 'This file is no longer on the phone. Remove it and add it again.' };
    } finally {
      this.uploads.delete(file);
    }
  }

  private read(answer: PhoneCallAnswer): DaemonCallResult {
    if ('lost' in answer) return { ok: false, error: answer.error, lost: answer.lost };
    const { status } = answer;
    const data = parsed(answer.body);
    if (status >= 200 && status < 300) return { ok: true, status, data };
    const said = typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string' ? data.error : undefined;
    return { ok: false, status, error: said ?? `The computer answered ${status}.`, ...(data !== undefined ? { data } : {}) };
  }

  subscribe(sessionId: string, listener: (event: StreamEvent) => void): () => void {
    // The host starts on a blank session of its own, which no computer has.
    if (sessionId !== this.session.sessionId) return () => undefined;
    return this.open(undefined, listener);
  }

  subscribeChild(_rootId: string, childId: string, listener: (event: StreamEvent) => void): () => void {
    return this.open(childId, listener);
  }

  async status(): Promise<{ state: string }> {
    return { state: this.connected ? 'connected' : 'away' };
  }

  onStatus(listener: (status: { state: string }) => void): () => void {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  }

  /** The computer's own link reaches whichever of its daemons holds a session, so one it answers for is never joined from here. */
  async join(): Promise<{ ok: false; reason: 'no-host'; message: string }> {
    return { ok: false, reason: 'no-host', message: 'This session is open in another Ordewell on the computer.' };
  }

  async leave(): Promise<void> {}

  private open(child: string | undefined, listener: (event: StreamEvent) => void): () => void {
    const stream = ++this.lastStream;
    this.streams.set(stream, listener);
    this.bridge.follow(stream, child).catch(() => this.end(stream, BROKEN, 'refused'));
    return () => {
      if (this.streams.delete(stream)) void this.bridge.unfollow(stream).catch(() => undefined);
    };
  }

  private end(stream: number, code: number, reason: string): void {
    const listener = this.streams.get(stream);
    this.streams.delete(stream);
    listener?.({ kind: 'closed', code, reason });
  }
}

function parsed(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
