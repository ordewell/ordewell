import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Smartphone, Trash2 } from 'lucide-react';
import { Button } from '@ordewell/ui/design';
import { DaemonRefusal, groupTypedCode, lastSeenWords, qrCode, RELAY_LIMITS, remoteAccessWords } from '@ordewell/core/plan-utils';
import type { PairedPhoneEntry, PhonesResponse, TypedCodeResponse } from '@ordewell/core';
import { confirm } from '../../session/ConfirmDialog';
import { callDaemon, messageOf } from '../../session/daemon';
import { useDaemonStatus } from '../../useDaemonStatus';
import { knowPhone } from './knownPhones';

/** How often the list is read: while a code waits for its phone, and while it only says who was last seen. */
const WAITING_MS = 1_000;
const RESTING_MS = 10_000;

/** Whether the user, asked, wants the phone gone. */
export async function confirmRemoval(name: string, computer: string): Promise<boolean> {
  const choice = await confirm({
    kind: 'remove_phone',
    destructive: true,
    message: uiText('Remove {name}?', { name }),
    detail: uiText('It is disconnected at once and can no longer reach {computer}. To use it again, pair it again.', { computer }),
    choices: [{ id: 'remove', label: uiText('Remove') }],
  });
  return choice === 'remove';
}

/**
 * Puts a code away that nobody watches any more. One a phone has just taken is
 * past that, and PhoneNotice then names the phone, as it does when the daemon
 * cannot be asked.
 */
const endInvite = (id: string): void => { void callDaemon('phones.endInvite', { id }).catch(() => undefined); };

/**
 * Whether phones may reach a computer at all, the phones paired with it, and
 * pairing and removing one (ADR-0088). While remote access is off it is the
 * switch alone, with any phones still paired. Every call goes to the window's
 * own daemon, so in a window on another machine all of it is that machine's and
 * nothing here acts on this one (ADR-0084 M10); the switch is only shown there,
 * since nobody turns it but at that machine. An Ordewell there from before
 * the switch is shown only where a relay is set, as it was then.
 */
export function Phones({ host }: { host?: string }): JSX.Element | null {
  const [answer, setAnswer] = useState<PhonesResponse>();
  const [problem, setProblem] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [pairing, setPairing] = useState(false);
  const [turning, setTurning] = useState(false);
  const live = useRef(true);
  const opener = useRef<HTMLButtonElement>(null);
  const connected = useDaemonStatus()?.state === 'connected';

  const read = useCallback(async (): Promise<PhonesResponse | undefined> => {
    try {
      const next = await callDaemon('phones.list');
      if (live.current) setAnswer(next);
      return next;
    } catch {
      // The daemon is away, which the window says for itself: the list stays as it was last read.
      return undefined;
    }
  }, []);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  // Read again when a daemon is back: it may have been restarted with a relay.
  useEffect(() => { if (connected) void read(); }, [connected, read]);

  // Only an answer that says so: one section must not take Settings down with it over an answer it cannot read.
  const shown = answer !== undefined && Array.isArray(answer.phones) && (answer.remote !== undefined || typeof answer.relay === 'string' || answer.problem !== undefined);
  useEffect(() => {
    if (!shown) return undefined;
    const timer = setInterval(() => { void read(); }, pairing ? WAITING_MS : RESTING_MS);
    return () => clearInterval(timer);
  }, [shown, pairing, read]);

  if (!shown) return null;
  const computer = host ?? uiText('this computer');
  const { remote } = answer;
  const off = answer.relay === null;
  const other = remote?.on ? 'off' : 'on';

  const turn = async (on: boolean): Promise<void> => {
    setProblem(undefined);
    setTurning(true);
    try {
      const next = await callDaemon('phones.setRemote', undefined, { on });
      if (live.current) setAnswer(next);
    } catch (error) {
      if (live.current) setProblem(messageOf(error));
    }
    if (live.current) setTurning(false);
  };

  const remove = async (phone: PairedPhoneEntry): Promise<void> => {
    if (!await confirmRemoval(phone.name, computer)) return;
    setProblem(undefined);
    setRemoving(phone.id);
    try {
      await callDaemon('phones.remove', { id: phone.id });
    } catch (error) {
      if (live.current) setProblem(messageOf(error));
    }
    await read();
    if (live.current) setRemoving(undefined);
  };

  return (
    <section className="settings-section" aria-labelledby="settings-phones">
      <div className="settings-section-head">
        <h3 id="settings-phones">{uiText('Phones')}</h3>
        {!off && <Button ref={opener} size="sm" icon={Smartphone} onClick={() => setPairing(true)}>{uiText('Pair a phone')}</Button>}
      </div>
      {remote && (
        <label className="settings-toggle">
          <input type="checkbox" checked={remote.on} disabled={turning || host !== undefined || remote.setIn !== undefined} onChange={(event) => { void turn(event.target.checked); }} />
          <span>{uiText('Remote access')}</span>
          <span className="settings-hint">{remoteAccessWords(answer)}</span>
          {host !== undefined && remote.setIn === undefined && <span className="settings-hint">{uiText('To turn it {other}, run `ordewell pair {other2}` on {host}.', { other, other2: other, host })}</span>}
        </label>
      )}
      {answer.problem && <p className="settings-hint" role="status">{answer.problem}</p>}
      {problem && <p className="settings-hint settings-phones-problem" role="alert">{problem}</p>}
      {!off && <p className="settings-hint">{uiText('A paired iPhone has full control of the sessions on {computer}.', { computer })}</p>}
      {off && answer.phones.length > 0 && <p className="settings-hint">{uiText('These phones cannot connect while it is off.')}</p>}
      {answer.phones.length === 0 ? (
        !off && <p className="settings-hint">{uiText('No phones are paired with {computer}.', { computer })}</p>
      ) : (
        <ul className="settings-phones" aria-label={uiText("Paired phones")}>
          {answer.phones.map((phone) => (
            <li key={phone.id} className="settings-phone">
              <span className="settings-phone-name">
                <span>{phone.name}</span>
                <span className="settings-hint">{uiText('{lastSeenWords} · Paired {localeDateString}', { lastSeenWords: lastSeenWords(phone), localeDateString: new Date(phone.pairedAt).toLocaleDateString() })}</span>
                {phone.notices && <span className="settings-hint">{phone.notices}</span>}
              </span>
              <Button size="sm" variant="ghost" icon={Trash2} disabled={removing !== undefined} aria-label={`Remove ${phone.name}`} onClick={() => { void remove(phone); }}>{uiText('Remove')}</Button>
            </li>
          ))}
        </ul>
      )}
      {pairing && (
        <PairDialog
          computer={computer}
          answer={answer}
          read={read}
          onClose={() => { setPairing(false); opener.current?.focus(); }}
        />
      )}
    </section>
  );
}

/** What the dialog has: the code and when it stops working, by this window's clock. */
interface Code { uri: string; until: number; known: ReadonlySet<string> }

/** The code to type: on its way, there, or not to be had, with the reason if it is worth a line. */
type Typed = 'making' | TypedCodeResponse | { problem?: string };

/**
 * The invite `id` as a code to type. A daemon from before them has no such
 * route, and its dialog is what it always was: the QR code alone.
 */
async function typedCode(id: string): Promise<Typed> {
  try {
    const typed = await callDaemon('phones.typedCode', { id });
    return typeof typed?.code === 'string' ? typed : {};
  } catch (error) {
    return error instanceof DaemonRefusal && error.code === 'typed_code_unavailable' ? { problem: error.message } : {};
  }
}

/**
 * One phone's pairing: the code to scan with the same one to type under it,
 * until a phone has taken it or its five minutes are over. It is a secret
 * (whoever reads it can pair), so the page holds no text of the QR code, and
 * neither is logged or kept. It works only while the dialog is open.
 */
function PairDialog({ computer, answer, read, onClose }: {
  computer: string;
  answer: PhonesResponse;
  read(): Promise<PhonesResponse | undefined>;
  onClose(): void;
}): JSX.Element {
  const [code, setCode] = useState<Code>();
  const [typed, setTyped] = useState<Typed>('making');
  const [problem, setProblem] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const live = useRef(true);
  /** The invite no phone has taken yet, to end with the dialog. */
  const open = useRef<string>();
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const detailId = useId();

  const make = useCallback(async (): Promise<void> => {
    setCode(undefined);
    setTyped('making');
    setProblem(undefined);
    try {
      // Who is paired already, read just before: any other phone after it is the one that took the code.
      const before = await callDaemon('phones.list');
      const { id, uri } = await callDaemon('phones.pair');
      // Counted from here, not from the answer's `expires`: another machine's clock need not agree with this one's.
      const made = Date.now();
      if (!live.current) return endInvite(id);
      open.current = id;
      setNow(made);
      setCode({ uri, until: made + RELAY_LIMITS.pairingTtlSeconds * 1000, known: new Set(before.phones.map((phone) => phone.id)) });
      const answer = await typedCode(id);
      // A newer code may be on the screen by now.
      if (live.current && open.current === id) setTyped(answer);
    } catch (error) {
      if (live.current) setProblem(messageOf(error));
    }
  }, []);

  // Once: StrictMode runs an effect twice, and a second code would replace the first.
  const started = useRef(false);
  useEffect(() => {
    live.current = true;
    panel.current?.focus();
    if (!started.current) {
      started.current = true;
      void make();
    }
    return () => {
      live.current = false;
      if (open.current !== undefined) endInvite(open.current);
      open.current = undefined;
    };
  }, [make]);

  const paired = code && answer.phones.find((phone) => !code.known.has(phone.id));
  const left = code ? Math.max(0, Math.ceil((code.until - now) / 1000)) : 0;
  const expired = code !== undefined && !paired && left === 0;
  const waiting = code !== undefined && !paired && !expired;
  const pairedId = paired?.id;
  useEffect(() => {
    if (pairedId === undefined) return;
    open.current = undefined;
    // Named here, so it needs no banner.
    knowPhone(pairedId);
  }, [pairedId]);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [waiting]);
  // The code's last second may have taken a phone the last read did not show yet.
  useEffect(() => { if (expired) void read(); }, [expired, read]);

  const title = paired ? uiText('Paired {name}', { name: paired.name }) : uiText('Pair a phone');
  return (
    <div className="frame-scrim session-confirm-scrim">
      <div
        ref={panel}
        className="session-confirm phone-pair"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={detailId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
          // A modal keeps Tab inside it: the window behind cannot be acted on until it is answered.
          if (event.key !== 'Tab') return;
          const buttons = [...(panel.current?.querySelectorAll<HTMLElement>('button') ?? [])];
          const at = buttons.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : (at + 1) % buttons.length;
          event.preventDefault();
          buttons[next]?.focus();
        }}
      >
        <p id={titleId} className="session-confirm-message" role="status">{title}</p>
        {paired ? (
          <p id={detailId} className="session-confirm-detail">{uiText('It can now control the sessions on {computer}. If this is not your phone, remove it from the list.', { computer })}</p>
        ) : expired ? (
          <p id={detailId} className="session-confirm-detail" role="alert">{uiText('The code expired and no phone was paired.')}</p>
        ) : problem ? (
          <p id={detailId} className="session-confirm-detail" role="alert">{problem}</p>
        ) : (
          <>
            <p id={detailId} className="session-confirm-detail">{uiText('In the Ordewell app on your iPhone, choose Pair a computer and scan this code.')}</p>
            {code ? <QrCode text={code.uri} label={uiText("Pairing code")} /> : <div className="phone-pair-code" aria-hidden="true" />}
            <TypedCode typed={typed} />
            <p className="settings-hint phone-pair-left">
              {code ? `Works once, for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} more, while this is open.` : uiText('Making a code…')}
            </p>
            {code && answer.link !== 'connected' && (
              <p className="settings-hint" role="status">{answer.problem ?? uiText('Connecting to the relay.')} {uiText('No phone can pair until the relay is connected.')}</p>
            )}
          </>
        )}
        <div className="session-confirm-actions">
          {(expired || problem) && <Button variant="primary" onClick={() => { void make(); }}>{uiText('New code')}</Button>}
          <Button onClick={onClose}>{paired ? uiText('Done') : uiText('Close')}</Button>
        </div>
      </div>
    </div>
  );
}

/** The code to type. Its place is kept while it is made, so the dialog does not jump. */
function TypedCode({ typed }: { typed: Typed }): JSX.Element | null {
  if (typed === 'making') return <div className="phone-pair-typed" aria-hidden="true" />;
  if (!('code' in typed)) return typed.problem ? <p className="settings-hint phone-pair-left" role="status">{typed.problem}</p> : null;
  return (
    <div className="phone-pair-typed">
      <p className="settings-hint">{uiText('No camera? Type this code in the app.')}</p>
      {/* Read out a character at a time: a screen reader would try the groups as words. */}
      <p className="phone-pair-groups" role="img" aria-label={`Code to type: ${[...typed.code].join(' ')}`}>
        {groupTypedCode(typed.code).map((group, i) => <span key={i}>{group}</span>)}
      </p>
      {typed.relay !== undefined && <p className="settings-hint">Your relay’s address: <span className="phone-pair-relay">{typed.relay}</span></p>}
    </div>
  );
}

/** Four light modules around the code, which a scanner needs. */
const MARGIN = 4;

/** `text` as a QR code, dark on light in either theme: a camera reads no other. */
function QrCode({ text, label }: { text: string; label: string }): JSX.Element {
  const { side, path } = useMemo(() => {
    const modules = qrCode(text);
    return {
      side: modules.length + 2 * MARGIN,
      path: modules.map((row, y) => row.map((dark, x) => (dark ? `M${x + MARGIN} ${y + MARGIN}h1v1h-1z` : '')).join('')).join(''),
    };
  }, [text]);
  return (
    <svg className="phone-pair-code" role="img" aria-label={label} viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges">
      <rect width={side} height={side} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
