import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { activate, deactivate } from '../extension';

vi.mock('../ExtensionHost', () => ({
  createExtension: vi.fn(() => ({ start: vi.fn(), dispose: vi.fn() })),
}));

/**
 * Activation is where VS Code first touches Ordewell's folder (the settings
 * watch makes it), so the seal key is made first: on a machine that never ran
 * Ordewell, the folder it finds is then not read as one an earlier release made.
 */

let root: string;
let restoreEnv: () => void;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-seal-'));
  restoreEnv = setEnv(homeEnv(path.join(root, 'home')));
});

afterEach(() => {
  deactivate();
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('extension activation on a machine that never ran Ordewell', () => {
  it('makes the seal key as a first run, with a boundary no file saved before sealing lies behind', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const context = { secrets: { get: async () => undefined }, extensionUri: vscode.Uri.file('/extension') } as unknown as vscode.ExtensionContext;

    await activate(context);

    const dir = path.join(os.homedir(), '.ordewell');
    expect(fs.existsSync(path.join(dir, 'session-seal.key'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'session-seal.since'), 'utf-8')).toBe('0');
  });
});
