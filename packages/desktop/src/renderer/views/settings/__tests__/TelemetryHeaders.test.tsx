import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import {
  applyTelemetrySecretPatch, defaultTelemetrySettings, savedTelemetrySecrets, validateTelemetrySecretPatch, validateTelemetrySecrets, validateTelemetrySettings,
  type TelemetrySecrets, type TelemetrySettings,
} from '@ordewell/core/plan-utils';
import type { TelemetrySettingsRequest } from '@ordewell/core';
import { Telemetry } from '../Telemetry';

/** Saves as `TelemetryHost.update` does, the check of the merged keys included. */
async function open(shared: Partial<TelemetrySettings['shared']>, secrets: TelemetrySecrets) {
  const base = defaultTelemetrySettings();
  const world = { settings: { ...base, enabled: true, shared: { ...base.shared, ...shared } }, secrets };
  const answer = () => ({ settings: structuredClone(world.settings), saved: savedTelemetrySecrets(world.secrets), status: { traces: { dropped: 0 }, metrics: { dropped: 0 }, logs: { dropped: 0 } } });
  render(<Telemetry host={{
    read: async () => answer(), test: async () => ({ results: {} }),
    save: async (request: TelemetrySettingsRequest) => {
      const settings = validateTelemetrySettings(request.settings);
      world.secrets = validateTelemetrySecrets(applyTelemetrySecretPatch(world.secrets, validateTelemetrySecretPatch(request.secrets ?? {})));
      world.settings = settings;
      return answer();
    },
  }} />);
  await settle();
  return world;
}
const settle = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const shared = () => within(screen.getByRole('group', { name: 'Shared endpoint' }));
async function rename(name: string) {
  const input = shared().getByRole('textbox', { name: 'Header name' });
  fireEvent.change(input, { target: { value: name } });
  fireEvent.blur(input);
  await settle();
}

it('removes the old value of a renamed header', async () => {
  const world = await open({ auth: 'header', headerName: 'X-Old' }, { shared: { headers: { 'X-Old': 'old-secret' } } });
  await rename('X-New');
  expect(world.settings.shared.headerName).toBe('X-New');
  expect(world.secrets.shared?.headers ?? {}).toEqual({});
});

it('removes the value of a dropped header', async () => {
  const world = await open({ extraHeaders: ['X-Extra'] }, { shared: { headers: { 'X-Extra': 'extra-secret' } } });
  fireEvent.click(shared().getByRole('button', { name: 'Stop sending Shared header X-Extra' }));
  await settle();
  expect(world.settings.shared.extraHeaders).toEqual([]);
  expect(world.secrets.shared?.headers ?? {}).toEqual({});
});

it('still saves a header value after several renames', async () => {
  const world = await open({ auth: 'header', headerName: 'X-0' }, {});
  for (let i = 1; i <= 6; i++) {
    await rename(`X-${i}`);
    const value = shared().getByLabelText('Shared Header value');
    fireEvent.change(value, { target: { value: `value-${i}` } });
    fireEvent.keyDown(value, { key: 'Enter' });
    await settle();
  }
  expect(world.secrets.shared?.headers?.['X-6']).toBe('value-6');
});

it('removes the old value when only the case of a name changes, and no other', async () => {
  const world = await open({ auth: 'header', headerName: 'X-Key', extraHeaders: ['X-Extra'] }, { shared: { token: 't', headers: { 'X-Key': 'old', 'X-Extra': 'kept' } }, logs: { token: 'l' } });
  await rename('x-key');
  expect(world.secrets).toEqual({ shared: { token: 't', headers: { 'X-Extra': 'kept' } }, logs: { token: 'l' } });
});

it('keeps the value of a header whose name waits for another field to be fixed', async () => {
  const world = await open({ auth: 'header', headerName: 'X-Old' }, { shared: { headers: { 'X-Old': 'old' } } });
  const port = shared().getByRole('textbox', { name: 'Port' });
  fireEvent.change(port, { target: { value: 'wrong' } });
  fireEvent.blur(port);
  await rename('X-New');
  const value = shared().getByLabelText('Shared Header value');
  fireEvent.change(value, { target: { value: 'new' } });
  fireEvent.keyDown(value, { key: 'Enter' });
  await settle();
  // A switch is saved over the settings in force, which still name the old header.
  fireEvent.click(screen.getByRole('checkbox', { name: 'Tool output' }));
  await settle();
  expect(world.secrets.shared?.headers).toEqual({ 'X-Old': 'old', 'X-New': 'new' });
  fireEvent.change(port, { target: { value: '4318' } });
  fireEvent.blur(port);
  await settle();
  expect(world.settings.shared.headerName).toBe('X-New');
  expect(world.secrets.shared?.headers).toEqual({ 'X-New': 'new' });
});
