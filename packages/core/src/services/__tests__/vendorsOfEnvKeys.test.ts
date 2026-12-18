import { describe, it, expect } from 'vitest';
import { vendorsOfEnvKeys } from '../apiProviders';

describe('vendorsOfEnvKeys', () => {
  it('names the vendors whose key or endpoint variable was written, and no other', () => {
    expect(vendorsOfEnvKeys(['OPENROUTER_API_KEY'])).toEqual(['openrouter']);
    expect(vendorsOfEnvKeys(['ANTHROPIC_API_KEY', 'GEMINI_BASE_URL'])).toEqual(['google', 'anthropic']);
    expect(vendorsOfEnvKeys(['OPENAI_COMPATIBLE_BASE_URL'])).toEqual(['openai_compatible']);
  });

  it('names none for a variable that is no vendor\'s', () => {
    expect(vendorsOfEnvKeys(['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT'])).toEqual([]);
  });
});
