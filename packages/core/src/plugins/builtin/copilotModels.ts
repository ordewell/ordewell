import type { DiscoveredModel } from '../../models/Task';
import type { RunnerManifest } from '../types';

const MODEL_SETTING = /^\s*`model`:/;
const LISTED_VALUE = /^\s+- "([^"]+)"\s*$/;

/**
 * The models `copilot help config` lists under its `model` setting, the only
 * catalog the CLI prints. The list ends at the blank line before the next
 * setting. It is Copilot's whole catalog, not what this account may use, so a
 * listed model can still be refused when a task runs.
 */
export function parseCopilotModels(output: string, _manifest: RunnerManifest): DiscoveredModel[] {
  const lines = output.split('\n');
  const start = lines.findIndex((line) => MODEL_SETTING.test(line));
  if (start < 0) return [];
  const models: DiscoveredModel[] = [];
  for (const line of lines.slice(start + 1)) {
    const listed = LISTED_VALUE.exec(line);
    if (!listed) break;
    models.push({ modelId: listed[1], modelLabel: listed[1], variants: [] });
  }
  return models;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * The models Copilot's `models.list` says the account runs, less those its
 * organisation disabled, and `auto` unless none of its tiers is enabled. A
 * plan with the automatic choice alone (Student, Free) answers no model and an
 * enabled tier (#940); 1.0.105 names no tiers, so its empty list leaves `auto`
 * to a start. Null for an answer of another shape.
 */
export function readCopilotAccountModels(result: Record<string, unknown>): DiscoveredModel[] | null {
  if (!Array.isArray(result.models)) return null;
  const models = result.models.flatMap((entry: unknown): DiscoveredModel[] => {
    const { id, name, policy } = record(entry);
    if (typeof id !== 'string' || !id || id === 'auto' || record(policy).state === 'disabled') return [];
    return [{ modelId: id, modelLabel: typeof name === 'string' && name ? name : id, variants: [] }];
  });
  const { tiers } = record(result.auto);
  const automatic = Array.isArray(tiers) ? tiers.some((tier: unknown) => record(record(tier).status).enabled === true) : models.length > 0;
  if (automatic) models.push({ modelId: 'auto', modelLabel: 'Auto', variants: [] });
  return models;
}
