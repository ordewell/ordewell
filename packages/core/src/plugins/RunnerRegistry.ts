import type { RunnerManifest, RunnerEntry } from './types';
import { BUILTIN_MANIFESTS } from './builtin';
import type { IConfig } from '../interfaces/IConfig';
import { accountManifest, listRunnerAccounts, type RunnerAccount } from '../services/RunnerAccounts';
import { baseRunnerOf } from '../services/runnerAccountIds';

export interface RunnerRegistryOptions {
  /** The user's runner accounts (ADR-0082), asked on every look so one added in another process is listed. */
  accounts?: () => readonly RunnerAccount[];
}

export class RunnerRegistry {
  private readonly runners = new Map<string, RunnerEntry>(
    BUILTIN_MANIFESTS.map((manifest) => [manifest.name, { manifest }]),
  );

  private readonly accounts: () => readonly RunnerAccount[];

  // What a host probe found out about a runner's modes. Kept beside the
  // manifests rather than written into them: manifests are shared constants,
  // and a probe's answer belongs to one host and can change.
  private readonly unavailableModes = new Map<string, Record<string, string>>();

  constructor(options: RunnerRegistryOptions = {}) {
    this.accounts = options.accounts ?? listRunnerAccounts;
  }

  /** Mark modes of a runner unusable on this host, by mode id and reason; an empty record clears them. */
  setUnavailableModes(id: string, reasons: Record<string, string>): void {
    if (Object.keys(reasons).length === 0) this.unavailableModes.delete(id);
    else this.unavailableModes.set(id, reasons);
  }

  get(id: string): RunnerEntry | undefined {
    const entry = this.runners.get(id) ?? this.accountEntry(id);
    // An account's runner is its agent's binary: what the host probe found of one is true of the other.
    const reasons = this.unavailableModes.get(id) ?? this.unavailableModes.get(baseRunnerOf(id));
    if (!entry || !reasons || !entry.manifest.modes) return entry;
    const modes = entry.manifest.modes.map((m) => (reasons[m.id] ? { ...m, unavailable: reasons[m.id] } : m));
    return { ...entry, manifest: { ...entry.manifest, modes } };
  }

  private accountEntry(id: string): RunnerEntry | undefined {
    if (!id.includes(':')) return undefined;
    const account = this.accounts().find((candidate) => candidate.runnerId === id);
    const manifest = account && accountManifest(account);
    return manifest ? { manifest } : undefined;
  }

  getManifest(id: string): RunnerManifest | undefined {
    return this.get(id)?.manifest;
  }

  /** Every runner in picker order: each agent, then its accounts' runners in the order they were added. */
  list(): RunnerEntry[] {
    const accounts = this.accounts();
    return [...this.runners.keys()].flatMap((id) => [
      this.get(id)!,
      ...accounts.filter((account) => account.runner === id).flatMap((account) => this.get(account.runnerId) ?? []),
    ]);
  }

  listEnabled(config: IConfig): RunnerEntry[] {
    return this.list().filter((entry) => config.enabledRunners.includes(entry.manifest.name));
  }

  listEnabledIds(config: IConfig): string[] {
    return this.listEnabled(config).map((entry) => entry.manifest.name);
  }
}
