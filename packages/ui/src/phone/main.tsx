import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../scale.css';
import '../styles.css';
import '../design.css';
import './phone.css';
import { PhoneNavigation } from './navigation';
import { keepFieldInSight } from './keyboard';
import { phoneBridge, type PhoneEvents, type PostToApp } from './bridge';
import { PhoneRoot } from './PhoneRoot';
import type { PhoneSessionHost } from './phoneSessionHost';
import { PhoneTransport } from './phoneTransport';

/*
 * The page of the iOS app's session screen, run by the app in a content world
 * of its own beside a page that allows no script (SessionPage.swift).
 */

declare global {
  interface Window {
    webkit?: { messageHandlers?: { ordewell?: { postMessage: PostToApp } } };
  }
}

let events: PhoneTransport['events'] | undefined;
let navigation: PhoneNavigation | undefined;
let shown: PhoneSessionHost | undefined;
const settingsListeners = new Set<() => void>();
const waitingListeners = new Set<() => void>();
const heardBy = (listeners: Set<() => void>) => (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const onSettings = heardBy(settingsListeners);
const onWaiting = heardBy(waitingListeners);

/** What the app calls, by name; before the page is ready there is nothing to tell. */
export const status: PhoneEvents['status'] = (connected) => events?.status(connected);
export const frame: PhoneEvents['frame'] = (stream, text) => events?.frame(stream, text);
export const closed: PhoneEvents['closed'] = (stream, code, reason) => events?.closed(stream, code, reason);

export const uploaded: PhoneEvents['uploaded'] = (file, share) => events?.uploaded(file, share);
export const remember: PhoneEvents['remember'] = () => shown?.remember() ?? null;

export const back: PhoneEvents['back'] = () => navigation?.goBack();
export const settings: PhoneEvents['settings'] = () => { for (const listener of [...settingsListeners]) listener(); };
export const waiting: PhoneEvents['waiting'] = () => { for (const listener of [...waitingListeners]) listener(); };

/**
 * Everything larger, wrapped to the screen: the viewport is as many of ui's
 * pixels wide as fit at that scale. Fixed at it, so iOS does not zoom to a
 * field being typed in; the person's own text size is in the scale.
 */
export const scale: PhoneEvents['scale'] = (value) => {
  drawnAt = value;
  fit();
};

let drawnAt = 1;

/** Again when the view changes its width: an iPad turned, or its window resized. */
function fit(): void {
  const seen = window.visualViewport;
  const meta = document.querySelector('meta[name="viewport"]');
  if (!seen || !meta) return;
  // `device-width` would keep the page as wide as the view whatever its scale.
  const width = Math.round(seen.width * seen.scale / drawnAt);
  const content = `width=${width}, initial-scale=${drawnAt}, minimum-scale=${drawnAt}, maximum-scale=${drawnAt}, viewport-fit=cover`;
  if (meta.getAttribute('content') !== content) meta.setAttribute('content', content);
  document.documentElement.style.setProperty('--phone-scale', String(drawnAt));
}

async function begin(): Promise<void> {
  const app = window.webkit?.messageHandlers?.ordewell;
  const root = document.getElementById('root');
  if (!app || !root) return;
  // Called on the handler itself: it is a native object that a bare function has lost.
  const bridge = phoneBridge((request) => app.postMessage(request));
  const start = await bridge.ready();
  scale(start.scale);
  window.addEventListener('resize', fit);
  keepFieldInSight();
  const transport = new PhoneTransport(bridge, start);
  events = transport.events;
  navigation = new PhoneNavigation(bridge);
  createRoot(root).render(
    <PhoneRoot start={start} bridge={bridge} transport={transport} navigation={navigation} onHost={(host) => { shown = host; }} onSettings={onSettings} onWaiting={onWaiting} />,
  );
}

void begin();
