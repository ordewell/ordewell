import { useEffect, useRef, useState } from 'react';
import type { TerminalEvent } from '../../shared/bridge';
import { readClipboardText, writeClipboardText } from '../clipboard';
import { isMac } from '../frame/keys';
import type { TermHandle } from '../views/terminal/xterm';

/**
 * The terminal one step of the setup runs in (ADR-0084 M13). Main chose the
 * program; what is typed goes to it and nowhere else, so a password or a
 * passphrase is answered at ssh's own prompt.
 */
export function SetupTerminal({ platform, onEnd }: {
  platform: string | undefined;
  /** The program ended, or, with `failure`, never started. */
  onEnd(failure?: string): void;
}): JSX.Element {
  // A failed copy or paste leaves the program running, so it is said apart.
  const [clipboardNote, setClipboardNote] = useState<string>();
  const screen = useRef<HTMLDivElement>(null);
  const end = useRef(onEnd);
  end.current = onEnd;

  useEffect(() => {
    let live = true;
    let term: TermHandle | undefined;
    let pty: number | undefined;
    let observer: ResizeObserver | undefined;

    const run = async (): Promise<void> => {
      try {
        const { createTerm } = await import('../views/terminal/xterm');
        const handle = await createTerm({
          onData: (data) => { if (pty !== undefined) void window.ordewell.terminal.write(pty, data); },
          onLink: (url) => { void window.ordewell.terminal.openLink(url); },
          screenReaderMode: false,
          readClipboard: readClipboardText,
          writeClipboard: writeClipboardText,
          onClipboardError: (title, reason) => { if (live) setClipboardNote(`${title}: ${reason}`); },
        }, isMac(platform ?? ''));
        if (!live) { handle.dispose(); return; }
        term = handle;
        if (screen.current) {
          handle.mount(screen.current);
          if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(() => {
              const size = handle.fit();
              if (pty !== undefined) void window.ordewell.terminal.resize(pty, size.cols, size.rows);
            });
            observer.observe(screen.current);
          }
        }
        const size = handle.size();
        let exited = false;
        const result = await window.ordewell.terminal.open(
          { repo: '.', scope: { kind: 'checkout' }, cols: size.cols, rows: size.rows, setup: true },
          (event: TerminalEvent) => {
            if (event.kind === 'data') { handle.write(event.data); return; }
            if (event.kind !== 'exit') return;
            exited = true;
            pty = undefined;
            if (live) end.current();
          },
        );
        if (!live) { if (result.ok) void window.ordewell.terminal.close(result.id); return; }
        if (!result.ok) { end.current(result.message); return; }
        if (exited) return;
        pty = result.id;
        handle.focus();
      } catch (error) {
        if (live) end.current(`The terminal could not be opened. ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    void run();

    return () => {
      live = false;
      observer?.disconnect();
      if (pty !== undefined) void window.ordewell.terminal.close(pty);
      pty = undefined;
      term?.dispose();
    };
  }, [platform]);

  return (
    <>
      <div ref={screen} className="welcome-login-terminal" aria-label="Setup terminal" />
      {clipboardNote !== undefined && <p className="welcome-login-hint" role="alert">{clipboardNote}</p>}
    </>
  );
}
