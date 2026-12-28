import type { SettingsService } from '../services/SettingsService';
import type { TelemetrySettingsRequest, TelemetrySettingsResponse } from '../daemonContract';
import { configure, shutdown, status, testSend } from '.';
import {
  savedTelemetrySecrets, validateTelemetrySecretPatch, validateTelemetrySettings, type TelemetrySignal, type TelemetryTestResults,
} from './contract';
import { patchTelemetryKeys, readTelemetryKeys } from './keys';

/**
 * How often the files are looked at whatever the watch says. A watch can miss
 * a save or die (SettingsService.watch), and an export turned off elsewhere
 * must stop here; it also finds a key saved alone, which no watch is set on.
 */
const LOOK_MS = 2_000;

/**
 * Telemetry as a host runs it: what the user saved, in force from
 * {@link start} to {@link shutdown}, whichever process of the machine saves a
 * change. One per process, as the export itself is.
 */
export class TelemetryHost {
  private inForce?: string;
  private watch?: { dispose(): void };
  private looks?: NodeJS.Timeout;
  private closing?: Promise<void>;

  /** `onChange` hears that a change is in force, wherever it was made. */
  constructor(private readonly deps: { settings: SettingsService; onChange?: () => void }) {}

  start(): void {
    if (this.watch || this.closing) return;
    this.apply(false);
    this.watch = this.deps.settings.watch(() => this.apply());
    this.looks = setInterval(() => this.apply(), LOOK_MS).unref();
  }

  read(): TelemetrySettingsResponse {
    return { settings: this.deps.settings.getTelemetry(), saved: savedTelemetrySecrets(readTelemetryKeys()), status: status() };
  }

  /** Saves and applies. Throws a `TelemetryInputError`, saving nothing, for what is not valid. */
  update({ settings, secrets }: TelemetrySettingsRequest): TelemetrySettingsResponse {
    const next = validateTelemetrySettings(settings);
    const patch = secrets && validateTelemetrySecretPatch(secrets);
    // The keys first: settings that need one never go into force without it.
    if (patch) patchTelemetryKeys(patch);
    this.deps.settings.setTelemetry(next);
    this.apply();
    return this.read();
  }

  /** Sends a made-up record to each of `signals` that is on, where the saved settings say and nowhere else. */
  async test(signals?: readonly TelemetrySignal[]): Promise<TelemetryTestResults> {
    this.apply();
    return testSend(signals);
  }

  /** Bounded, however the receivers answer. A second call waits for the first, so neither exits over it. */
  shutdown(): Promise<void> {
    this.watch?.dispose();
    clearInterval(this.looks);
    return this.closing ??= shutdown();
  }

  private apply(tell = true): void {
    // Before the host started, or once it is going, nothing is to be sent.
    if (this.inForce === undefined && tell || this.closing) return;
    const settings = this.deps.settings.getTelemetry();
    const keys = readTelemetryKeys();
    const now = JSON.stringify([settings, keys]);
    if (now === this.inForce) return;
    configure(settings, keys);
    this.inForce = now;
    if (tell) this.deps.onChange?.();
  }
}
