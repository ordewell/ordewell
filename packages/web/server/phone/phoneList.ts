import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICES_FILE, type E2eStore, type PairedPhone } from '@ordewell/core';

/**
 * The paired phones as `devices.json` lists them now, read again only when the
 * file changed, so it can be asked before every message (ADR-0088). A list that
 * cannot be read is undefined, and lets no phone in until it can.
 */
export class PhoneList {
  private stamp: string | undefined;
  private phones: readonly PairedPhone[] | undefined;
  private said = false;

  constructor(private readonly store: E2eStore) {}

  now(): readonly PairedPhone[] | undefined {
    const stamp = this.look();
    if (stamp !== this.stamp) {
      this.phones = this.read();
      // One not read is tried again: what stopped it may have been a moment's.
      this.stamp = this.phones && stamp;
    }
    return this.phones;
  }

  /** Whether this very phone is still paired: one paired again under the same relay key is another. */
  holds({ id, noise, relay }: PairedPhone): boolean {
    return this.now()?.some((phone) => phone.id === id && phone.noise === noise && phone.relay === relay) ?? false;
  }

  private look(): string {
    try {
      const { ino, size, mtimeNs, ctimeNs } = statSync(join(this.store.dir, DEVICES_FILE), { bigint: true });
      return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    } catch (err) {
      return `none:${(err as NodeJS.ErrnoException).code}`;
    }
  }

  private read(): readonly PairedPhone[] | undefined {
    try {
      const phones = this.store.phones();
      this.said = false;
      return phones;
    } catch {
      if (!this.said) console.error(`[web] ${DEVICES_FILE} could not be read, so no phone is let in.`);
      this.said = true;
      return undefined;
    }
  }
}
