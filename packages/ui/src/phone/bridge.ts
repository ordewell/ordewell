/**
 * The iOS app's whole bridge (`ios/OrdewellKit/.../Web/SessionWebView.swift`):
 * the few things the session screen may ask, and what the app tells it. The
 * app checks every message as something a stranger sent. A route goes by its
 * id with its parameters: which computer, which session's folder, and every
 * key are the app's alone, and nothing here can ask for them.
 */
export type PhoneRequest =
  | { type: 'ready' }
  | { type: 'call'; route: string; params?: Record<string, string>; body?: string }
  | { type: 'follow'; stream: number; child?: string }
  | { type: 'unfollow'; stream: number }
  | { type: 'ask'; message: string; detail?: string; choices: { id: string; label: string }[] }
  | { type: 'openLink'; url: string };

/** What `ready` answers: the one session this page shows. */
export interface PhoneSessionStart {
  sessionId: string;
  workspace: string;
  connected: boolean;
  /** How much larger than ui's own sizes everything is drawn. */
  scale: number;
}

/** What `call` answers. `lost`: no answer came, and what is known of it. */
export type PhoneCallAnswer = { status: number; body: string } | { lost: 'not-made' | 'unanswered'; error: string };

/** What the app says, by the name it calls. */
export interface PhoneEvents {
  status(connected: boolean): void;
  scale(scale: number): void;
  frame(stream: number, text: string): void;
  closed(stream: number, code: number, reason: string): void;
}

export interface PhoneBridge {
  ready(): Promise<PhoneSessionStart>;
  call(route: string, params: Record<string, string> | undefined, body: string | undefined): Promise<PhoneCallAnswer>;
  follow(stream: number, child?: string): Promise<void>;
  unfollow(stream: number): Promise<void>;
  ask(message: string, detail: string | undefined, choices: { id: string; label: string }[]): Promise<string | null>;
  openLink(url: string): Promise<void>;
}

/** Posts a message to the app and resolves with its answer; rejected for one it refuses. */
export type PostToApp = (request: PhoneRequest) => Promise<unknown>;

export function phoneBridge(post: PostToApp): PhoneBridge {
  return {
    ready: async () => await post({ type: 'ready' }) as PhoneSessionStart,
    call: async (route, params, body) => await post({
      type: 'call', route, ...(params ? { params } : {}), ...(body !== undefined ? { body } : {}),
    }) as PhoneCallAnswer,
    follow: async (stream, child) => { await post({ type: 'follow', stream, ...(child !== undefined ? { child } : {}) }); },
    unfollow: async (stream) => { await post({ type: 'unfollow', stream }); },
    ask: async (message, detail, choices) => await post({ type: 'ask', message, ...(detail !== undefined ? { detail } : {}), choices }) as string | null,
    openLink: async (url) => { await post({ type: 'openLink', url }); },
  };
}
