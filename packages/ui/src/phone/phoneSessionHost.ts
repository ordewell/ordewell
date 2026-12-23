import { isBuiltinSlashCommand, resolveSlashAlias } from '../shared/slashCommands';
import type { WebviewToHost } from '../shared/protocol';
import { DaemonSessionHost } from '../host/DaemonSessionHost';
import type { HostEnv } from '../host/hostEnv';
import type { PhoneBridge, PhoneSessionStart } from './bridge';
import type { PhoneTransport } from './phoneTransport';

/** The built-in commands that make sense in one session on a phone: the rest set something up on the computer or leave the session. */
export const PHONE_COMMANDS: ReadonlySet<string> = new Set(['compact']);

function phoneEnv(bridge: PhoneBridge): HostEnv {
  return {
    surface: 'phone',
    appName: 'the phone app',
    confirm: async (request) => {
      const answer = await bridge.ask(request.message, request.detail, request.choices.map(({ id, label }) => ({ id, label })));
      return request.choices.find((choice) => choice.id === answer)?.id ?? null;
    },
    askForKey: () => { throw new Error('API keys are added on the computer, not from a phone.'); },
    openLogin: () => { throw new Error('Sign in on the computer: a phone cannot.'); },
    // The app opens an https page alone, in the phone's browser.
    openExternal: (url) => { void bridge.openLink(url).catch(() => undefined); },
    // Nothing of a session is kept on the phone.
    storage: { get: () => null, set: () => undefined },
    onFocus: () => () => undefined,
  };
}

/** The one session of the page: ui's session logic over the app's channel, held to that session. */
export class PhoneSessionHost extends DaemonSessionHost {
  private readonly offStatus: () => void;

  constructor(private readonly start: PhoneSessionStart, private readonly phone: PhoneTransport, bridge: PhoneBridge) {
    super(start.workspace, phone, phoneEnv(bridge), { tellRestored: false, rereadOnRejoin: true });
    this.offStatus = phone.onStatus((status) => { if (status.state === 'connected') void this.show(); });
  }

  /** Whether the session itself is on screen, and not the blank one every host starts with. */
  get showing(): boolean {
    return this.sessionId === this.start.sessionId;
  }

  /** Opens the page's session, unless it is already open: its own socket keeps it from then on. */
  async show(): Promise<void> {
    if (this.showing || this.getSnapshot().opening !== undefined) return;
    if ((await this.phone.status()).state !== 'connected') return;
    await this.open(this.start.sessionId);
  }

  override async open(sessionId: string): Promise<void> {
    // The page is one session's: another is opened from the app's own list.
    if (sessionId !== this.start.sessionId) return;
    await super.open(sessionId);
  }

  override async handle(msg: WebviewToHost): Promise<void> {
    if (msg.type === 'newSession') return this.say('Start a new session on the computer: this phone opens the ones it has.');
    if ((msg.type === 'sendMessage' || msg.type === 'sendMessageNow' || msg.type === 'holdPrompt') && isBuiltinSlashCommand(msg.text)) {
      const command = resolveSlashAlias(msg.text.trim().split(/\s+/)[0]!.toLowerCase());
      if (!PHONE_COMMANDS.has(command.slice(1))) return this.say(`${command} is not available on the phone.`);
    }
    return super.handle(msg);
  }

  override release(): void {
    this.offStatus();
    super.release();
  }

  private say(text: string): Promise<void> {
    return super.handle({ type: 'addNote', text });
  }
}
