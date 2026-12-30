import { useEffect, useState } from 'react';
import { BannerList } from '../frame/Banners';
import type { Banner } from '../frame/api';
import { register } from '../views/update/UpdateNotice';

/**
 * "Check for Updates…" where no project is open: the banners a project window
 * answers with (views/update), over the welcome window's page. Only once it is
 * asked for: nothing about versions shows here by itself. `asked` is a window
 * the menu opened for the question, there being none to answer it.
 */
export function WelcomeUpdates({ asked }: { asked: boolean }): JSX.Element | null {
  const [banners, setBanners] = useState<readonly Banner[]>([]);

  useEffect(() => {
    let check: (() => void) | undefined;
    let off: (() => void) | undefined;
    const ask = (): void => {
      off ??= register({
        showBanner: (banner) => {
          setBanners((shown) => [...shown.filter((other) => other.id !== banner.id), banner]);
          return () => setBanners((shown) => shown.filter((other) => other !== banner));
        },
        registerCommand: (command) => {
          check = () => command.run();
          return () => undefined;
        },
        // No status bar to stand in, and the banners are in a live region of their own.
        registerSlot: () => () => undefined,
        announce: () => undefined,
      });
      check?.();
    };
    const offMenu = window.ordewell.app.onMenuCommand((id) => { if (id === 'update.check') ask(); });
    if (asked) ask();
    return () => { offMenu(); off?.(); };
  }, [asked]);

  return <div role="status"><BannerList banners={banners} /></div>;
}
