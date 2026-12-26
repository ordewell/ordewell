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
  | { type: 'openLink'; url: string }
  /** Leaves the session for the app's list of this computer's sessions, or for a new one's screen. */
  | { type: 'goTo'; screen: 'sessions' | 'newSession' }
  /**
   * The page shows the session, or with a title a screen inside it: the app
   * draws the title and the way back. `place` is where that is in words of the
   * page's own, which the app holds unread for a page it has to make anew.
   */
  | { type: 'screen'; title?: string; place?: string }
  /** What was typed and not sent, all of it each time, in words of the page's own: the session's next page is given it. */
  | { type: 'drafts'; text: string }
  /** Asks the person for photos and PDFs, at most `most`, by the system's own pickers. `beside`: the button, in shares of the page. */
  | { type: 'pickFiles'; most: number; beside: { x: number; y: number; width: number; height: number } }
  /** One pasted, its bytes in base64. */
  | { type: 'pasteFile'; name: string; data: string }
  /** Makes one picked or pasted ready to send. From here on the app holds its bytes, until `dropFile`, and answers this again. */
  | { type: 'takeFile'; file: string }
  | { type: 'uploadFile'; file: string }
  | { type: 'stopFile'; file: string }
  | { type: 'dropFile'; file: string }
  /** Every file a draft of this session still names: the app forgets the rest. */
  | { type: 'keepFiles'; files: string[] }
  /** A picture a message of this session was sent with, small: the app reads it and answers its pixels, never the file. */
  | { type: 'lookAtFile'; sha256: string }
  /** The person tapped a file a message was sent with: the app reads it and shows it over the page, which hears no more of it. */
  | { type: 'showFile'; sha256: string; name: string }
  /** A new session is to start in another of the projects the app was given; refused once it has begun. */
  | { type: 'project'; workspace: string }
  /** The new session is there: the page is that session's from now on. */
  | { type: 'started'; goal: string };

/** What `ready` answers: the one session this page shows. */
export interface PhoneSessionStart {
  sessionId: string;
  workspace: string;
  connected: boolean;
  /** How much larger than ui's own sizes everything is drawn. */
  scale: number;
  /** Where the last page of this screen was, in its own words (`screen`), when iOS ended it. */
  place?: string;
  /** What was typed in this session and not sent when its last page ended, in the page's own words (`drafts`). */
  drafts?: string;
  /**
   * The session as its last page left it in this sitting, in the page's own
   * words (`remember`): shown at once, and then read. In the app's memory
   * alone, and gone with its lock.
   */
  memory?: string;
  /**
   * Set while the session is still to be started, under the id the app made
   * for it: the computer's projects, the last used first, and whether a start
   * was already sent, by a page iOS ended since.
   */
  start?: { projects: string[]; begun: boolean };
}

/** What `call` answers. `lost`: no answer came, and what is known of it. */
export type PhoneCallAnswer = { status: number; body: string } | { lost: 'not-made' | 'unanswered'; error: string };

/** What `takeFile` answers: what there is to draw, or a sentence saying why it cannot be sent. */
export type PhoneFile = { name: string; kind: 'image' | 'pdf'; preview?: string } | { refused: string };

/** What `lookAtFile` answers: RGBA in base64, null where there is no small version, and `lost` where no answer came. */
export type PhonePicture = { pixels: string; width: number; height: number } | { lost: true } | null;

/** What the app says, by the name it calls. */
export interface PhoneEvents {
  status(connected: boolean): void;
  scale(scale: number): void;
  /** The app's own button for the session's settings. */
  settings(): void;
  /** A notice of the session was tapped: what waits on the person is shown, whatever was. */
  waiting(): void;
  /** The app's own way back out of a screen inside the session. */
  back(): void;
  frame(stream: number, text: string): void;
  /**
   * The page is about to go: what it shows of the session, for the next one
   * (`memory`), and what that will ask `sessions.load` first, which the app
   * asks ahead of it. Null while there is nothing whole to keep.
   */
  remember(): { text: string; ask: Record<string, string> } | null;
  closed(stream: number, code: number, reason: string): void;
  /** How much of a file's upload has gone, 0 to 1. */
  uploaded(file: string, share: number): void;
}

export interface PhoneBridge {
  ready(): Promise<PhoneSessionStart>;
  call(route: string, params: Record<string, string> | undefined, body: string | undefined): Promise<PhoneCallAnswer>;
  follow(stream: number, child?: string): Promise<void>;
  unfollow(stream: number): Promise<void>;
  ask(message: string, detail: string | undefined, choices: { id: string; label: string }[]): Promise<string | null>;
  openLink(url: string): Promise<void>;
  goTo(screen: 'sessions' | 'newSession'): Promise<void>;
  screen(title?: string, place?: string): Promise<void>;
  drafts(text: string): Promise<void>;
  pickFiles(most: number, beside: { x: number; y: number; width: number; height: number }): Promise<{ id: string; name: string }[]>;
  pasteFile(name: string, data: string): Promise<{ id: string; name: string }>;
  takeFile(file: string): Promise<PhoneFile>;
  uploadFile(file: string): Promise<PhoneCallAnswer>;
  stopFile(file: string): Promise<void>;
  dropFile(file: string): Promise<void>;
  keepFiles(files: string[]): Promise<void>;
  lookAtFile(sha256: string): Promise<PhonePicture>;
  showFile(sha256: string, name: string): Promise<void>;
  project(workspace: string): Promise<void>;
  started(goal: string): Promise<void>;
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
    goTo: async (screen) => { await post({ type: 'goTo', screen }); },
    screen: async (title, place) => { await post({ type: 'screen', ...(title !== undefined ? { title } : {}), ...(place !== undefined ? { place } : {}) }); },
    drafts: async (text) => { await post({ type: 'drafts', text }); },
    pickFiles: async (most, beside) => await post({ type: 'pickFiles', most, beside }) as { id: string; name: string }[],
    pasteFile: async (name, data) => await post({ type: 'pasteFile', name, data }) as { id: string; name: string },
    takeFile: async (file) => await post({ type: 'takeFile', file }) as PhoneFile,
    uploadFile: async (file) => await post({ type: 'uploadFile', file }) as PhoneCallAnswer,
    stopFile: async (file) => { await post({ type: 'stopFile', file }); },
    dropFile: async (file) => { await post({ type: 'dropFile', file }); },
    keepFiles: async (files) => { await post({ type: 'keepFiles', files }); },
    lookAtFile: async (sha256) => await post({ type: 'lookAtFile', sha256 }) as PhonePicture,
    showFile: async (sha256, name) => { await post({ type: 'showFile', sha256, name }); },
    project: async (workspace) => { await post({ type: 'project', workspace }); },
    started: async (goal) => { await post({ type: 'started', goal }); },
  };
}
