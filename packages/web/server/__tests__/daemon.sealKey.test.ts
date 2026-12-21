import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { globalDataDir } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';

// The pool is where the daemon first makes Ordewell's folder (its machine id); it is stopped there.
vi.mock('../pool/orchestratorPool', () => ({
  OrchestratorPool: class {
    constructor() {
      throw new Error('stop at the pool');
    }
  },
}));

import { runDaemon } from '../daemon';

let dir: string;
let restoreEnv: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-daemon-seal-'));
  restoreEnv = setEnv({ ...homeEnv(join(dir, 'home')), ORDEWELL_SETTINGS_PATH: join(dir, 'settings.json') });
});

afterEach(() => {
  restoreEnv();
  rmSync(dir, { recursive: true, force: true });
});

describe('the daemon started on a machine that never ran Ordewell', () => {
  it('makes the seal key as a first run before anything makes the folder, with a boundary no file saved before sealing lies behind', () => {
    expect(() => runDaemon(['--port', '0'])).toThrow('stop at the pool');

    expect(existsSync(join(globalDataDir(), 'session-seal.key'))).toBe(true);
    expect(readFileSync(join(globalDataDir(), 'session-seal.since'), 'utf-8')).toBe('0');
  });
});
