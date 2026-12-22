import { describe, it, expect } from 'vitest';
import * as runSettingsText from '../runSettingsText';
import * as planUtils from '../../plan-utils';
import { containersOffered, delegationOffered, type DelegationPlace } from '../runSettingsText';

const CHECKOUT = '/home/me/src/ordewell';
const atCheckout = (moduleDir: string, files = [`${CHECKOUT}/.git`, `${CHECKOUT}/packages/core/package.json`]): Omit<DelegationPlace, 'env'> => ({
  moduleDir, exists: (path) => files.includes(path),
});

/** Where the packaged desktop's daemon runs core from (packages/desktop/electron-builder.yml): no checkout above it. */
const PACKAGED_DESKTOP = '/Applications/Ordewell.app/Contents/Resources/app.asar.unpacked/node_modules/@ordewell/web/node_modules/@ordewell/core/dist';

/** ADR-0055 D21: offered in every build, unless ORDEWELL_DELEGATION=0; the user's budget is what turns it on. */
describe('the delegation kill switch', () => {
  it('offers delegation in a packaged desktop, an installed package and a packaged extension, with no variable set', () => {
    expect(delegationOffered({ moduleDir: PACKAGED_DESKTOP, env: undefined, exists: () => false })).toBe(true);
    expect(delegationOffered({ moduleDir: '/home/me/app/node_modules/@ordewell/core/dist', env: undefined, exists: () => false })).toBe(true);
    expect(delegationOffered({ moduleDir: '/home/me/.vscode/extensions/ordewell-0.12.0/dist', env: undefined, exists: () => true })).toBe(true);
  });

  it('is turned off by ORDEWELL_DELEGATION=0 alone, wherever it runs', () => {
    expect(delegationOffered({ moduleDir: PACKAGED_DESKTOP, env: '0', exists: () => false })).toBe(false);
    expect(delegationOffered({ ...atCheckout(`${CHECKOUT}/packages/core/dist`), env: '0' })).toBe(false);
    for (const env of ['1', 'true', 'false', 'off', '']) {
      expect(delegationOffered({ moduleDir: PACKAGED_DESKTOP, env, exists: () => false })).toBe(true);
    }
  });

  it('offers it where nothing can say where it runs, as in a webview, which asks its daemon', () => {
    expect(delegationOffered({ moduleDir: null, env: undefined, exists: () => false })).toBe(true);
  });

  it('is offered as these tests run: the variable is not set for them', () => {
    expect(process.env.ORDEWELL_DELEGATION).toBeUndefined();
    expect(delegationOffered()).toBe(true);
  });

  it('keeps no gate of its own for the surfaces, which each read their daemon\'s word', () => {
    expect(Object.keys(runSettingsText)).not.toContain('DELEGATION_OFFERED');
    expect(Object.keys(planUtils)).not.toContain('DELEGATION_OFFERED');
  });
});

/** ADR-0059 L5: containers are held to the same test, with their own variable, until the container review's findings are closed. */
describe('the containers switch', () => {
  it('is on only with ORDEWELL_CONTAINERS=1, in a checkout', () => {
    const place = atCheckout(`${CHECKOUT}/packages/core/dist`);
    expect(containersOffered({ ...place, env: undefined })).toBe(false);
    expect(containersOffered({ ...place, env: 'true' })).toBe(false);
    expect(containersOffered({ ...place, env: '1' })).toBe(true);
  });

  it('ignores the variable in a published package and in a packaged extension', () => {
    const project = '/home/me/app';
    const files = [`${project}/.git`, `${project}/packages/core/package.json`];
    expect(containersOffered({ moduleDir: `${project}/node_modules/@ordewell/core/dist`, env: '1', exists: (p) => files.includes(p) })).toBe(false);
    expect(containersOffered({ moduleDir: '/home/me/.vscode/extensions/ordewell-0.12.0/dist', env: '1', exists: () => true })).toBe(false);
  });

  it('is off as these tests run: the variable is not set for them', () => {
    expect(process.env.ORDEWELL_CONTAINERS).toBeUndefined();
    expect(containersOffered()).toBe(false);
  });
});
