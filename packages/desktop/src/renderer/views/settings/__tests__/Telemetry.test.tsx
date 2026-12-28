import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  applyTelemetrySecretPatch, DaemonRefusal, defaultTelemetrySettings, savedTelemetrySecrets, TELEMETRY_PRESETS, telemetryEndpoint,
  telemetryPresetSettings, validateTelemetrySecretPatch, validateTelemetrySettings,
  type TelemetryPreset, type TelemetrySecrets, type TelemetrySettings, type TelemetryStatus, type TelemetryTestResults,
} from '@ordewell/core/plan-utils';
import type { TelemetrySettingsRequest } from '@ordewell/core';
import { Telemetry } from '../Telemetry';

const quiet = (): TelemetryStatus => ({ traces: { dropped: 0 }, metrics: { dropped: 0 }, logs: { dropped: 0 } });

/** A daemon that keeps what it is given, judged by core as the real one must be. */
function fakeHost(initial: Partial<TelemetrySettings> = {}, secrets: TelemetrySecrets = {}) {
  const world = {
    settings: { ...defaultTelemetrySettings(), ...initial } as TelemetrySettings,
    secrets,
    status: quiet(),
    results: {} as TelemetryTestResults,
    saves: [] as TelemetrySettingsRequest[],
  };
  const answer = () => ({ settings: structuredClone(world.settings), saved: savedTelemetrySecrets(world.secrets), status: structuredClone(world.status) });
  const host = {
    read: vi.fn(async () => answer()),
    save: vi.fn(async (request: TelemetrySettingsRequest) => {
      world.saves.push(request);
      world.settings = validateTelemetrySettings(request.settings);
      world.secrets = applyTelemetrySecretPatch(world.secrets, validateTelemetrySecretPatch(request.secrets ?? {}));
      return answer();
    }),
    test: vi.fn(async () => ({ results: world.results })),
    onChange: undefined as ((listener: () => void) => () => void) | undefined,
  };
  return { world, host };
}

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

async function open(world = fakeHost(), props: { machine?: string; presets?: readonly TelemetryPreset[] } = {}) {
  render(<Telemetry host={world.host} {...props} />);
  await settle();
  return world;
}
const on = () => fakeHost({ enabled: true });

const group = (name: string) => within(screen.getByRole('group', { name }));
const shared = () => group('Shared endpoint');
const signal = (name: 'Traces' | 'Metrics' | 'Logs') => group(`${name} endpoint`);
const box = (name: string, scope = screen as Pick<typeof screen, 'getByRole'>) => scope.getByRole('checkbox', { name });

async function type(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
  await settle();
}
async function click(element: HTMLElement) {
  fireEvent.click(element);
  await settle();
}
async function choose(select: HTMLElement, value: string) {
  fireEvent.change(select, { target: { value } });
  await settle();
}
const enable = (name: 'Traces' | 'Metrics' | 'Logs') => click(box(name, signal(name)));
const port = (scope: ReturnType<typeof group>) => scope.getByRole('textbox', { name: 'Port' });
const preset = () => screen.getByRole('combobox', { name: 'Preset' }) as HTMLSelectElement;
const auth = (scope: ReturnType<typeof group>) => scope.getByRole('combobox', { name: 'Authentication' });

describe('the master switch', () => {
  it('is all there is while off, and saves itself', async () => {
    const { world } = await open();
    const master = screen.getByRole('checkbox', { name: /Export traces, metrics and logs/ });
    expect(master).not.toBeChecked();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.queryByRole('combobox')).toBeNull();

    await click(master);
    expect(world.settings.enabled).toBe(true);
    expect(preset()).toBeInTheDocument();
    expect(screen.getByText('No signal is on, so nothing is sent.')).toBeInTheDocument();
  });

  it('says which machine 127.0.0.1 is when the session runs on another', async () => {
    await open(fakeHost(), { machine: 'buildbox' });
    expect(screen.getByText(/means buildbox, not this computer/)).toBeInTheDocument();
  });
});

describe('text to send', () => {
  it('is all off by default and each switch is saved alone', async () => {
    const { world } = await open(on());
    const content = group('Text to send');
    const names = ['Prompts', 'Replies', 'Thinking', 'Tool arguments', 'Tool output', 'File paths'];
    for (const name of names) expect(content.getByRole('checkbox', { name })).not.toBeChecked();

    await click(content.getByRole('checkbox', { name: 'Tool output' }));
    expect(world.settings.content).toEqual({ ...defaultTelemetrySettings().content, toolOutput: true });
  });
});

describe('manual setup', () => {
  it('sends every signal to one shared endpoint', async () => {
    const { world } = await open(on());
    await type(port(shared()), '5318');
    await type(shared().getByRole('textbox', { name: 'Base path' }), '/otel');
    await enable('Traces');
    await enable('Metrics');
    await enable('Logs');
    expect(screen.getByText('http://127.0.0.1:5318/otel/v1/traces')).toBeInTheDocument();
    expect(screen.getByText('http://127.0.0.1:5318/otel/v1/logs')).toBeInTheDocument();
    for (const key of ['traces', 'metrics', 'logs'] as const) {
      expect(telemetryEndpoint(world.settings, key)).toEqual({ owner: 'shared', port: 5318, path: `/otel/v1/${key}` });
    }
    // The address is fixed: it is text beside the port, never a field.
    expect(screen.queryByDisplayValue('127.0.0.1')).toBeNull();
  });

  it('gives each signal its own port and full path', async () => {
    const { world } = await open(on());
    for (const [name, number, path] of [['Traces', '10001', '/t'], ['Metrics', '10002', '/m'], ['Logs', '10003', '/l']] as const) {
      await enable(name);
      await click(box('Use the shared endpoint', signal(name)));
      await type(port(signal(name)), number);
      await type(signal(name).getByRole('textbox', { name: 'Path' }), path);
    }
    expect(telemetryEndpoint(world.settings, 'traces')).toEqual({ owner: 'traces', port: 10001, path: '/t' });
    expect(telemetryEndpoint(world.settings, 'metrics')).toEqual({ owner: 'metrics', port: 10002, path: '/m' });
    expect(telemetryEndpoint(world.settings, 'logs')).toEqual({ owner: 'logs', port: 10003, path: '/l' });
    expect(screen.getByText('http://127.0.0.1:10002/m')).toBeInTheDocument();
  });

  it('mixes traces on the shared endpoint with metrics and logs of their own', async () => {
    const { world } = await open(on());
    await enable('Traces');
    for (const [name, number, path] of [
      ['Metrics', '8428', '/opentelemetry/v1/metrics'], ['Logs', '9428', '/insert/opentelemetry/v1/logs'],
    ] as const) {
      await enable(name);
      await click(box('Use the shared endpoint', signal(name)));
      await type(port(signal(name)), number);
      await type(signal(name).getByRole('textbox', { name: 'Path' }), path);
    }
    expect(screen.getByText('http://127.0.0.1:4318/v1/traces')).toBeInTheDocument();
    expect(screen.getByText('http://127.0.0.1:8428/opentelemetry/v1/metrics')).toBeInTheDocument();
    expect(screen.getByText('http://127.0.0.1:9428/insert/opentelemetry/v1/logs')).toBeInTheDocument();
    expect(world.settings.metrics).toMatchObject({ enabled: true, shared: false, port: 8428 });
  });
});

describe('validation', () => {
  it('saves nothing core refuses, says why, and still lets the export be turned off', async () => {
    const { world } = await open(fakeHost({ enabled: true, traces: { ...defaultTelemetrySettings().traces, enabled: true } }));
    await type(port(shared()), '99999');
    expect(world.saves).toHaveLength(0);
    expect(shared().getByText('A port from 1 to 65535.')).toBeInTheDocument();
    expect(port(shared())).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Test' })).toBeDisabled();

    await type(shared().getByRole('textbox', { name: 'Base path' }), '/a/../b');
    expect(world.saves).toHaveLength(0);

    await click(screen.getByRole('checkbox', { name: /Export traces/ }));
    expect(world.settings.enabled).toBe(false);
    expect(world.settings.shared.port).toBe(4318);
  });

  it('wants a header name before a custom header is saved', async () => {
    const { world } = await open(on());
    await choose(auth(shared()), 'header');
    expect(world.saves).toHaveLength(0);
    expect(shared().getByText('Enter the header name.')).toBeInTheDocument();
    await type(shared().getByRole('textbox', { name: 'Header name' }), 'host');
    expect(shared().getByText('Not a header name that can be sent.')).toBeInTheDocument();
    await type(shared().getByRole('textbox', { name: 'Header name' }), 'x-api-key');
    expect(world.settings.shared).toMatchObject({ auth: 'header', headerName: 'x-api-key' });
  });

  it('puts a refused save back and shows the daemon\'s sentence', async () => {
    const world = on();
    world.host.save.mockRejectedValueOnce(new DaemonRefusal('The settings folder is read-only.', 400));
    await open(world);
    await type(port(shared()), '5000');
    expect(screen.getByRole('alert')).toHaveTextContent('The settings folder is read-only.');
    expect(port(shared())).toHaveValue('4318');
  });
});

describe('presets', () => {
  it.each(TELEMETRY_PRESETS.map((entry) => [entry.name, entry] as const))('fills in %s and turns no text on', async (_name, entry) => {
    const { world } = await open(on());
    await choose(preset(), entry.id);
    expect(world.settings).toEqual(telemetryPresetSettings(entry, { ...defaultTelemetrySettings(), enabled: true }));
    expect(world.saves.every((save) => save.secrets === undefined)).toBe(true);
    expect(preset().value).toBe(entry.id);
    expect(screen.getByText(entry.note)).toBeInTheDocument();
    for (const key of entry.signals) {
      const { port: number, path } = telemetryEndpoint(world.settings, key);
      expect(screen.getByText(`http://127.0.0.1:${number}${path}`)).toBeInTheDocument();
    }
  });

  it('lists a new catalog entry by itself, with its signals and the authentication it needs', async () => {
    const invented: TelemetryPreset = {
      id: 'invented', name: 'Invented Receiver', signals: ['logs'], note: 'Press the red button.', docs: [],
      endpoints: { logs: { port: 1234, path: '/in', auth: 'basic', extraHeaders: ['x-tenant'] } },
    };
    const { world } = await open(on(), { presets: [...TELEMETRY_PRESETS, invented] });
    await choose(preset(), 'invented');
    expect(screen.getByText('Signals: logs. Authentication: basic (user and password), header x-tenant.')).toBeInTheDocument();
    expect(screen.getByText('Press the red button.')).toBeInTheDocument();
    expect(world.settings.logs).toMatchObject({ enabled: true, shared: false, port: 1234, path: '/in', auth: 'basic', extraHeaders: ['x-tenant'] });
    expect(signal('Logs').getByRole('textbox', { name: 'Logs User' })).toBeInTheDocument();
  });

  it('shows Custom once a field it filled is edited', async () => {
    await open(on());
    await choose(preset(), 'jaeger');
    await type(port(shared()), '14318');
    expect(preset().value).toBe('');
    expect(screen.getByText('Changed since you picked Jaeger.')).toBeInTheDocument();
  });

  it('asks before replacing endpoints the user typed, and keeps saved secrets', async () => {
    const { world } = await open(fakeHost(
      { enabled: true, shared: { ...defaultTelemetrySettings().shared, port: 7000, auth: 'bearer' } },
      { shared: { token: 'sekret-token' } },
    ));
    await choose(preset(), 'jaeger');
    expect(world.saves).toHaveLength(0);
    await click(group('Replace endpoints').getByRole('button', { name: 'Cancel' }));
    expect(port(shared())).toHaveValue('7000');

    await choose(preset(), 'jaeger');
    await click(group('Replace endpoints').getByRole('button', { name: 'Replace' }));
    expect(world.settings.shared.port).toBe(4318);
    expect(world.secrets.shared?.token).toBe('sekret-token');
    const unused = within(screen.getByRole('list', { name: 'Saved values not in use' }));
    await click(unused.getByRole('button', { name: 'Remove Shared token' }));
    expect(world.secrets.shared).toBeUndefined();
  });

  it('does not ask when the fields still stand as a preset left them', async () => {
    const { world } = await open(on());
    await choose(preset(), 'jaeger');
    await choose(preset(), 'phoenix');
    expect(world.settings.shared.port).toBe(6006);
  });
});

describe('secrets', () => {
  async function write(scope: ReturnType<typeof group>, name: string, value: string) {
    fireEvent.change(scope.getByLabelText(name, { selector: 'input' }), { target: { value } });
    await click(scope.getByRole('button', { name: `Save ${name}` }));
  }

  it.each([
    ['bearer', ['Token'], (s: TelemetrySecrets) => [s.shared?.token]],
    ['basic', ['User', 'Password'], (s: TelemetrySecrets) => [s.shared?.user, s.shared?.password]],
    ['header', ['Header value'], (s: TelemetrySecrets) => [s.shared?.headers?.['x-key']]],
  ] as const)('sets, replaces and removes the values of %s authentication, never showing one', async (kind, labels, read) => {
    const { world } = await open(on());
    await choose(auth(shared()), kind);
    if (kind === 'header') await type(shared().getByRole('textbox', { name: 'Header name' }), 'x-key');
    for (const label of labels) await write(shared(), `Shared ${label}`, `first-${label}`.replaceAll(' ', ''));
    expect(read(world.secrets)).toEqual(labels.map((label) => `first-${label}`.replaceAll(' ', '')));
    expect(document.body.innerHTML).not.toContain('first-');

    for (const label of labels) {
      await click(shared().getByRole('button', { name: `Replace Shared ${label}` }));
      await write(shared(), `Shared ${label}`, 'zq-again');
    }
    expect(read(world.secrets)).toEqual(labels.map(() => 'zq-again'));
    expect(document.body.innerHTML).not.toContain('zq-again');

    for (const label of labels) await click(shared().getByRole('button', { name: `Remove Shared ${label}` }));
    expect(world.secrets).toEqual({});
  });

  it('adds an extra header with its value, and keeps the value until removed', async () => {
    const { world } = await open(on());
    const name = shared().getByRole('textbox', { name: 'Shared new header name' });
    fireEvent.change(name, { target: { value: 'connection' } });
    await click(shared().getByRole('button', { name: 'Add Shared header' }));
    expect(shared().getByRole('alert')).toHaveTextContent('Not a header name that can be sent.');
    fireEvent.change(name, { target: { value: 'x-tenant' } });
    await click(shared().getByRole('button', { name: 'Add Shared header' }));
    expect(world.settings.shared.extraHeaders).toEqual(['x-tenant']);
    await write(shared(), 'Shared x-tenant', 'acme');
    expect(world.secrets.shared?.headers).toEqual({ 'x-tenant': 'acme' });

    await click(shared().getByRole('button', { name: 'Stop sending Shared header x-tenant' }));
    expect(world.settings.shared.extraHeaders).toEqual([]);
    expect(world.secrets.shared?.headers).toEqual({ 'x-tenant': 'acme' });
    await click(screen.getByRole('button', { name: 'Remove Shared header x-tenant' }));
    expect(world.secrets).toEqual({});
  });

  it('refuses a value core would, without sending it', async () => {
    const { world } = await open(fakeHost({ enabled: true, shared: { ...defaultTelemetrySettings().shared, auth: 'basic' } }));
    await write(shared(), 'Shared User', 'a:b');
    expect(world.saves).toHaveLength(0);
    expect(shared().getByRole('alert')).toHaveTextContent('No colon, and no control characters.');
  });

  it('holds a signal\'s own secrets apart from the shared ones', async () => {
    const { world } = await open(on());
    await enable('Metrics');
    await click(box('Use the shared endpoint', signal('Metrics')));
    await choose(auth(signal('Metrics')), 'bearer');
    await write(signal('Metrics'), 'Metrics Token', 'm-token');
    expect(world.secrets).toEqual({ metrics: { token: 'm-token' } });
  });
});

describe('testing and health', () => {
  const traced = (extra: Partial<TelemetrySettings> = {}) => {
    const base = defaultTelemetrySettings();
    return fakeHost({ enabled: true, traces: { ...base.traces, enabled: true }, metrics: { ...base.metrics, enabled: true }, logs: { ...base.logs, enabled: true }, ...extra });
  };

  it('tells accepted, rejected and unreachable apart', async () => {
    const world = traced();
    world.world.results = { traces: { status: 200 }, metrics: { status: 401 }, logs: { error: 'network' } };
    await open(world);
    await click(screen.getByRole('button', { name: 'Test' }));
    const results = within(screen.getByRole('list', { name: 'Test results' }));
    expect(results.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Traces: Accepted', 'Metrics: Rejected (HTTP 401)', 'Logs: Unreachable',
    ]);
  });

  it('shows a signal\'s last error and what it dropped', async () => {
    const world = traced();
    world.world.status = { traces: { dropped: 7, lastError: { at: 0, error: 'timeout' } }, metrics: { dropped: 0 }, logs: { dropped: 0 } };
    await open(world);
    const problems = within(screen.getByRole('list', { name: 'Export problems' })).getAllByRole('listitem');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toHaveTextContent(/^Traces: last error .+: Unreachable: it did not answer in time\. 7 dropped\.$/);
  });

  it('drops the results once a setting changes', async () => {
    const world = traced();
    world.world.results = { traces: { status: 200 } };
    await open(world);
    await click(screen.getByRole('button', { name: 'Test' }));
    await type(port(shared()), '5000');
    expect(screen.queryByText('Traces: Accepted')).toBeNull();
  });

  it('says why the test could not be asked', async () => {
    const world = traced();
    world.host.test.mockRejectedValueOnce(new Error('the daemon is away'));
    await open(world);
    await click(screen.getByRole('button', { name: 'Test' }));
    expect(screen.getByRole('alert')).toHaveTextContent('the daemon is away');
  });
});

describe('a daemon that cannot answer', () => {
  it('shows nothing for one from before the export', async () => {
    const world = fakeHost();
    world.host.read.mockRejectedValue(new DaemonRefusal('Not found', 404));
    await open(world);
    expect(document.body.textContent).toBe('');
  });

  it('offers a retry for any other failure', async () => {
    const world = fakeHost();
    world.host.read.mockRejectedValueOnce(new Error('timed out'));
    await open(world);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the export settings: timed out");
    await click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByRole('checkbox', { name: /Export traces/ })).toBeInTheDocument();
  });
});

describe('a change made elsewhere', () => {
  it('is read again and drawn', async () => {
    const world = on();
    let tell = (): void => {};
    await open({ ...world, host: { ...world.host, onChange: (listener: () => void) => { tell = listener; return () => {}; } } });
    world.world.settings = { ...world.world.settings, shared: { ...world.world.settings.shared, port: 9999 } };
    await act(async () => { tell(); });
    await settle();
    expect(port(shared())).toHaveValue('9999');
  });
});
