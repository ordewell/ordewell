import { describe, expect, it } from 'vitest';
import { withoutPlanJson } from '../planJson';

const PLAN = '```json\n{\n  "tasks": [\n    { "id": "a" }\n  ]\n}\n```';

describe('withoutPlanJson', () => {
  it('keeps the words around a plan and drops the plan', () => {
    expect(withoutPlanJson(`Two tasks.\n\n${PLAN}\n\nRun it?`)).toBe('Two tasks.\n\n\n\nRun it?');
  });

  it('drops a plan at every point of its being written', () => {
    for (let end = '```json\n{'.length; end <= PLAN.length; end += 1) {
      expect(withoutPlanJson(`Two tasks.\n\n${PLAN.slice(0, end)}`).replace(/`+$/, '')).toBe('Two tasks.\n\n');
    }
  });

  it('leaves any other code as it is', () => {
    for (const text of ['```json\n{\n  "name": "harbor"\n}\n```', '```ts\nconst a = { tasks: 1 };\n```', 'plain { "tasks": 1 }']) expect(withoutPlanJson(text)).toBe(text);
  });
});
