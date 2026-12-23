import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../scale.css';
import '../styles.css';
import '../design.css';
import './phone.css';
import { phoneBridge, type PhoneEvents, type PostToApp } from './bridge';
import { PhoneApp } from './PhoneApp';
import { PhoneSessionHost } from './phoneSessionHost';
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

let events: PhoneEvents | undefined;

/** What the app calls, by name; before the page is ready there is nothing to tell. */
export const status: PhoneEvents['status'] = (connected) => events?.status(connected);
export const frame: PhoneEvents['frame'] = (stream, text) => events?.frame(stream, text);
export const closed: PhoneEvents['closed'] = (stream, code, reason) => events?.closed(stream, code, reason);

async function begin(): Promise<void> {
  const app = window.webkit?.messageHandlers?.ordewell;
  const root = document.getElementById('root');
  if (!app || !root) return;
  // Called on the handler itself: it is a native object that a bare function has lost.
  const bridge = phoneBridge((request) => app.postMessage(request));
  const start = await bridge.ready();
  const transport = new PhoneTransport(bridge, start);
  events = transport.events;
  const host = new PhoneSessionHost(start, transport, bridge);
  createRoot(root).render(<PhoneApp host={host} transport={transport} />);
  void host.show();
}

void begin();
