import { uiText } from '@ordewell/core/plan-utils';
import type { PairedPhoneEntry } from '@ordewell/core';
import type { FrameApi, Unregister } from '../../frame/api';
import { callDaemon, messageOf } from '../../session/daemon';
import { knownPhones, knowPhone, onKnownPhone } from './knownPhones';
import { confirmRemoval } from './Phones';

const LOOK_MS = 10_000;

/**
 * The computer's own word that a phone was paired with it (ADR-0088): a banner
 * for each phone the user has not been told of, wherever its code was shown and
 * whether or not anybody still watched it. There is no code to compare when a
 * phone pairs, so this is what tells of one that is not the user's. It stays
 * until it is answered, over a restart too.
 */
export function register(api: FrameApi): Unregister {
  const computer = api.host ?? uiText('this computer');
  const shown = new Map<string, () => void>();
  let phones: PairedPhoneEntry[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let over = false;

  const draw = (): void => {
    const known = knownPhones();
    const news = phones.filter(({ id }) => !known.has(id));
    for (const [id, dismiss] of shown) {
      if (news.some((phone) => phone.id === id)) continue;
      dismiss();
      shown.delete(id);
    }
    for (const phone of news) if (!shown.has(phone.id)) shown.set(phone.id, show(phone));
  };

  const show = ({ id, name }: PairedPhoneEntry): (() => void) => api.showBanner({
    id: `phone.${id}`,
    tone: 'warning',
    title: `${name} was paired with ${computer}`,
    body: uiText('It has full control of the sessions here. If it is not your phone, remove it.'),
    actions: [
      {
        label: uiText('Remove'),
        run: async () => {
          if (!await confirmRemoval(name, computer)) return;
          try {
            await callDaemon('phones.remove', { id });
          } catch (error) {
            api.announce(messageOf(error));
          }
          await look();
        },
      },
      { label: uiText('It is mine'), run: () => knowPhone(id) },
    ],
  });

  const rest = (): void => {
    clearInterval(timer);
    timer = undefined;
  };

  const look = async (): Promise<void> => {
    try {
      const answer = await callDaemon('phones.list');
      if (over) return;
      // No phone can be paired without a relay, and a daemon reads which one it has only as it starts.
      if (typeof answer.relay !== 'string') rest();
      if (Array.isArray(answer.phones)) phones = answer.phones;
      draw();
    } catch {
      // The daemon is away, or serves no phones: nothing new is known.
    }
  };

  const watch = (): void => {
    rest();
    timer = setInterval(() => { void look(); }, LOOK_MS);
    void look();
  };

  let connected = false;
  const heard = (state: string): void => {
    if (over || (state === 'connected') === connected) return;
    connected = !connected;
    if (connected) watch();
    else rest();
  };
  const offStatus = window.ordewell.daemon.onStatus(({ state }) => heard(state));
  void window.ordewell.daemon.status().then(({ state }) => heard(state));
  const offKnown = onKnownPhone(draw);

  return () => {
    over = true;
    rest();
    offStatus();
    offKnown();
    for (const dismiss of shown.values()) dismiss();
  };
}
