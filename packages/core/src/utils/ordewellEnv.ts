/**
 * The variables Ordewell set in its own environment, apart from the ones it
 * was launched with (ADR-0087): a line it loaded from `~/.ordewell/.env`, or
 * a key a save wrote. Which one a value is decides whether a child may have
 * it: a provider key the user exported is theirs to hand on, one Ordewell
 * saved for its own planner is not (#511). Held per process and never in the
 * environment itself, so no child inherits the record.
 */
interface Setting {
  /** What Ordewell set it to; undefined once it took it out. */
  value: string | undefined;
  /** What the process was launched with, before Ordewell first set it. */
  launched: string | undefined;
}

// By name in upper case: Windows names a variable in any case.
const settings = new Map<string, Setting>();

/**
 * Set `name` in this process's environment as Ordewell's own, or take it out
 * when `value` is undefined. The value the process was launched with is kept
 * aside the first time, so a child can still be handed it.
 */
export function setOrdewellEnv(name: string, value: string | undefined): void {
  const key = name.toUpperCase();
  const launched = settings.has(key) ? settings.get(key)?.launched : process.env[name];
  settings.set(key, { value, launched });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Whether `name=value` is what Ordewell set, with the value the process was
 * launched with (undefined when there was none): null for a value it did not
 * set, which is the launch environment's or a workspace's.
 */
export function ordewellSetting(name: string, value: string): { launched: string | undefined } | null {
  const setting = settings.get(name.toUpperCase());
  return setting !== undefined && setting.value === value ? { launched: setting.launched } : null;
}

/** Forget every record, for a test that set some. The environment stays as it is. */
export function forgetOrdewellEnv(): void {
  settings.clear();
}
