import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICES_FILE, type E2eStore, type PairedPhone } from '@ordewell/core';

/**
 * The paired phones as `devices.json` lists them now, read again only when the
 * file changed, so it can be asked before every message (ADR-0088). A list that
 * cannot be read is no list: every phone is refused until it can.
 */
export class PhoneList {
  private stamp: string | undefined;
  private phones: readonly PairedPhone[] = [];

  constructor(private readonly store: E2eStore) {}

  now(): readonly PairedPhone[] {
    const stamp = this.look();
    if (stamp !== this.stamp) {
      this.phones = this.read();
      this.stamp = stamp;
    }
    return this.phones;
  }

  /** Whether this very phone is still paired: one paired again under the same relay key is another. */
  holds({ id, noise, relay }: PairedPhone): boolean {
    return this.now().some((phone) => phone.id === id && phone.noise === noise && phone.relay === relay);
  }

  private look(): string {
    try {
      const { ino, size, mtimeNs, ctimeNs } = statSync(join(this.store.dir, DEVICES_FILE), { bigint: true });
      return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    } catch (err) {
      return `none:${(err as NodeJS.ErrnoException).code}`;
    }
  }

  private read(): readonly PairedPhone[] {
    try {
      return this.store.phones();
    } catch {
      console.error(`[web] ${DEVICES_FILE} could not be read, so no phone is let in.`);
      return [];
    }
  }
}
