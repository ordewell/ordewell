import { describe, it, expect } from 'vitest';
import { phoneAccessFor, phoneSettingsRefusal } from '../phoneAccess';

describe('phoneAccessFor', () => {
  it('reads the mark of the row a request names', () => {
    expect(phoneAccessFor('GET', '/api/server')).toBe('no-folder');
    expect(phoneAccessFor('POST', '/api/server/shutdown')).toBe('computer-only');
    expect(phoneAccessFor('POST', '/api/accounts/claude-code:work/login')).toBe('computer-only');
    expect(phoneAccessFor('POST', '/api/phones/pair')).toBe('computer-only');
    expect(phoneAccessFor('PATCH', '/api/settings')).toBe('by-key');
  });

  it('lets a phone start a session in a known folder alone, and tells the strict mark apart', () => {
    for (const path of ['/api/plans/s1/converse/start', '/api/plans/s1/generate', '/api/plans/s1/start']) expect(phoneAccessFor('POST', path)).toBe('new-session');
    expect(phoneAccessFor('GET', '/api/workspaces/projects')).toBe('no-folder');
  });

  it('keeps accounts and containers to the computer, read or written', () => {
    expect(phoneAccessFor('GET', '/api/accounts')).toBe('computer-only');
    expect(phoneAccessFor('GET', '/api/settings/containers')).toBe('computer-only');
  });

  it('fills a path param with any one segment', () => {
    expect(phoneAccessFor('GET', '/api/sessions/abc/tasks/t1/log/2')).toBe('in-project');
    expect(phoneAccessFor('POST', '/api/plans/s1/tasks/t1/checkpoint/approve')).toBe('in-project');
  });

  it('names no row for a path no row has, so nothing new is allowed by default', () => {
    expect(phoneAccessFor('PUT', '/api/phones')).toBeUndefined();
    expect(phoneAccessFor('GET', '/api/sessions/abc/unheard-of')).toBeUndefined();
    expect(phoneAccessFor('GET', '/health')).toBeUndefined();
  });

  it('keeps the method: a path a row has under another method is no row', () => {
    expect(phoneAccessFor('DELETE', '/api/server')).toBeUndefined();
    expect(phoneAccessFor('GET', '/api/server/shutdown')).toBeUndefined();
  });

  it('reads a trailing slash and a HEAD as the router does', () => {
    expect(phoneAccessFor('GET', '/api/server/')).toBe('no-folder');
    expect(phoneAccessFor('HEAD', '/api/server')).toBe('no-folder');
    expect(phoneAccessFor('HEAD', '/api/server/shutdown')).toBeUndefined();
  });

  it('is the strictest of the rows a request could be, never the friendliest', () => {
    // `/api/sessions/pins` is a literal row and also reads as `/api/sessions/:id`: a path two rows name takes the stricter mark.
    expect(phoneAccessFor('GET', '/api/sessions/pins')).toBe('in-project');
    const rows = [
      { method: 'GET', path: '/api/x/:id', phone: 'in-project' },
      { method: 'GET', path: '/api/x/secret', phone: 'computer-only' },
      { method: 'GET', path: '/api/y/:id', phone: 'in-project' },
      { method: 'GET', path: '/api/y/keyed', phone: 'by-key' },
    ] as const;
    expect(phoneAccessFor('GET', '/api/x/secret', rows)).toBe('computer-only');
    expect(phoneAccessFor('GET', '/api/x/other', rows)).toBe('in-project');
    expect(phoneAccessFor('GET', '/api/y/keyed', rows)).toBe('by-key');
  });
});

describe('phoneSettingsRefusal', () => {
  it('lets run settings through', () => {
    expect(phoneSettingsRefusal({ run: { autorun: true, supervisorLevel: 'act', mergeAtGatesAutomatically: true }, sessionId: 's1', workspace: '/w' })).toBeUndefined();
  });

  it('lets Full/Guarded, Parallel tasks and the planner, model and effort picks through', () => {
    expect(phoneSettingsRefusal({ autonomousMode: true })).toBeUndefined();
    expect(phoneSettingsRefusal({ env: { ORDEWELL_MAX_PARALLEL: '3' } })).toBeUndefined();
    expect(phoneSettingsRefusal({ env: { AI_PROVIDER: 'openai', ORCHESTRATOR_MODEL: 'm', ORDEWELL_PLANNER_EFFORT: 'high' }, sessionId: 's1' })).toBeUndefined();
    expect(phoneSettingsRefusal({ orchestratorModel: 'm', plannerThinkingEffort: 'low', persist: false })).toBeUndefined();
  });

  it('refuses the days after which unused sessions are deleted, which the desktop asks about first', () => {
    expect(phoneSettingsRefusal({ run: { sessionDeletionDays: 30 } })).toMatch(/sessionDeletionDays/);
  });

  it('refuses the account\'s connectors, and a run setting it does not know', () => {
    expect(phoneSettingsRefusal({ run: { autorun: true, tasksUseClaudeAiConnectors: true } })).toMatch(/tasksUseClaudeAiConnectors/);
    // An older phone still shows the removed limits (ADR-0055 D19): taken, and ignored where it is saved.
    expect(phoneSettingsRefusal({ run: { delegatedTasksPerPlan: 5, tasksPerChildPlan: 40 } })).toBeUndefined();
    expect(phoneSettingsRefusal({ run: { somethingNew: 1 } })).toMatch(/somethingNew/);
    expect(phoneSettingsRefusal({ run: JSON.parse('{"__proto__":1,"constructor":1}') as Record<string, unknown> })).toMatch(/constructor/);
  });

  it('refuses a provider key or endpoint, named back', () => {
    expect(phoneSettingsRefusal({ env: { OPENAI_API_KEY: 'sk-x' } })).toMatch(/OPENAI_API_KEY/);
    expect(phoneSettingsRefusal({ env: { OPENROUTER_API_KEY: '' } })).toMatch(/OPENROUTER_API_KEY/);
  });

  it('refuses a web-search key whole, even beside a run setting', () => {
    expect(phoneSettingsRefusal({ run: { autorun: true }, env: { ORDEWELL_MAX_PARALLEL: '2', ORDEWELL_WEB_SEARCH_KEY: 'k' } })).toMatch(/ORDEWELL_WEB_SEARCH_KEY/);
  });

  it('refuses a key the daemon would itself refuse, and a setting it does not know', () => {
    expect(phoneSettingsRefusal({ env: { NODE_OPTIONS: '--require x' } })).toMatch(/NODE_OPTIONS/);
    expect(phoneSettingsRefusal({ somethingNew: 1 })).toMatch(/somethingNew/);
  });

  it('refuses a body it cannot read key by key', () => {
    expect(phoneSettingsRefusal({ env: 'OPENAI_API_KEY=x' })).toBeDefined();
    expect(phoneSettingsRefusal({ env: ['OPENAI_API_KEY'] })).toBeDefined();
    expect(phoneSettingsRefusal({ run: 'autorun' })).toBeDefined();
  });
});
