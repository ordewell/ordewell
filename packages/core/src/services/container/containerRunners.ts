import type { RunnerLaunch } from '../executionLease';
import { CONNECTORS } from '../harness/connectors';
import type { ModelApi } from './modelGateway';

/** What a task's container holds for its runner to find. */
export interface PlacedRunner {
  /** The gateway's port on the container's loopback, under a key the gateway holds. */
  gatewayPort: number | null;
  signedIn: boolean;
}

/** A person's own sign-in for one runner, and how a task gets its copy of it: a runner never sees the volume (ADR-0059 L7). */
export interface ContainerSignIn {
  /** The kept volume, which a helper mounts read-only at `/login`. */
  volume: string;
  /** Where the runner talks to its service once it holds that sign-in. */
  hosts: readonly string[];
  /** The helper's command, which leaves the task's copy in its volume and exits 3 for a sign-in that is no use. */
  copy: readonly string[];
  /** A helper's command that says, with no network, whether the volume holds a sign-in: exit 0 for one, 1 for none. Absent, only {@link copy} says. */
  ask?: readonly string[];
  /** The copy, which the runner can read: a probe's proof that `cred.unreadable` does not hold. */
  path: string;
  env: Readonly<Record<string, string>>;
}

/** What a container needs to run one runner, declared by its connector: all a lease knows of it. */
export interface RunnerContainer {
  /** What the image has to hold. */
  binary: string;
  /** The model API its login is for: a key for any other stays on this host. */
  api: ModelApi;
  /** By provider id, the APIs it picks from a model's id and no gateway carries for it, so no broker login reaches them. */
  unbrokered?: Readonly<Record<string, ModelApi>>;
  signIn: ContainerSignIn;
  /** Its launch's arguments, for what it cannot be told by a variable. */
  args(launch: RunnerLaunch, placed: PlacedRunner): readonly string[];
}

/** One runner a container has been proven with. A protocol that needs this host's loopback or its own sandbox has not. */
export interface ContainerRunner extends RunnerContainer {
  id: string;
}

/** The runners a container has been proven with: those whose connector says what one needs. */
export const CONTAINER_RUNNERS: readonly ContainerRunner[] = Object.entries(CONNECTORS)
  .flatMap(([id, { container }]) => (container ? [{ id, ...container }] : []));

export const containerRunner = (id: string | undefined): ContainerRunner | undefined => CONTAINER_RUNNERS.find((runner) => runner.id === id);

export const CONTAINER_RUNNER_IDS: readonly string[] = CONTAINER_RUNNERS.map(({ id }) => id);

/** Every runner's sign-in hosts, for a surface's check, which knows no task's runner. */
export const ALL_SIGN_IN_HOSTS: readonly string[] = [...new Set(CONTAINER_RUNNERS.flatMap(({ signIn }) => signIn.hosts))];

export const signInRemedy = ({ volume }: ContainerSignIn): string => `Sign in as docs/containers.md shows, so it is kept in the ${volume} volume.`;

/**
 * Where a model's own API is, by the provider id of the task's assigned model.
 * A broker's key that stops at this host's gateway reaches no host; one handed
 * over, and a person's own sign-in, reaches its provider. An unknown provider
 * adds nothing: `containers.allow` is where a person names it.
 */
const MODEL_HOSTS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['api.anthropic.com'],
  openai: ['api.openai.com'],
  opencode: ['opencode.ai'],
  'opencode-go': ['opencode.ai'],
  openrouter: ['openrouter.ai'],
  google: ['generativelanguage.googleapis.com'],
  'google-vertex': ['aiplatform.googleapis.com'],
  'github-copilot': ['api.individual.githubcopilot.com'],
  groq: ['api.groq.com'],
  mistral: ['api.mistral.ai'],
  deepseek: ['api.deepseek.com'],
  xai: ['api.x.ai'],
};

/** The provider id of a flat `provider/model` id, or null for one with no slash. */
const providerOf = (model: string): string | null => {
  const slash = model.indexOf('/');
  return slash > 0 && slash < model.length - 1 ? model.slice(0, slash) : null;
};

/**
 * Why a broker login cannot serve this runner on this model, if it cannot. Such
 * a task's key stays on this host (ADR-0059 L7), so it would start with no way
 * to its model, and no other key in the login stands in for that one.
 */
export function brokerRefusal({ id, unbrokered }: ContainerRunner, model: string | undefined): string | null {
  const provider = model ? providerOf(model) : null;
  const api = provider ? unbrokered?.[provider] : undefined;
  if (!api) return null;
  return `${id} reaches ${model} through ${api.name}, and a broker login keeps ${api.keyVariable} from it, since no gateway carries that traffic here: assign the task another model or runner, or use the "own-sign-in" login.`;
}

/** What a model's traffic reaches directly, which a gateway or an allowlist may make unnecessary. */
export function modelHosts(model: string | undefined): readonly string[] {
  if (!model) return [];
  const provider = providerOf(model);
  return provider ? MODEL_HOSTS[provider] ?? [] : [];
}
