import type { LegacyPlanState, Task } from '@ordewell/core';

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();

/** A session of the shape and size weeks of work leave: hundreds of tasks, long handoffs, and megabytes of what tools printed. */
export function largeSession({ tasks = 450, messages = 1700, steps = 4300 } = {}): LegacyPlanState {
  const total = messages + steps;
  // The steps lie evenly among the messages, as a planner's do.
  const stepEvery = total / steps;
  return {
    status: 'approved', runners: ['codex'], generatedAt: at(0), lastUpdated: at(total),
    tasks: Array.from({ length: tasks }, (_, i): Task => ({
      id: `task-${i}`, order: i + 1, title: `Task ${i}`, type: 'ai', description: `What task ${i} is for.`, dependencies: i > 0 ? [`task-${i - 1}`] : [], subtasks: [],
      status: i < tasks - 5 ? 'completed' : 'pending', assignedRunner: 'codex', taskMode: 'build', prompt: `Prompt ${i}. ${'Do this with care. '.repeat(120)}`,
      ...(i < tasks - 5 ? {
        handoff: { summary: `Handoff ${i}. ${'It is done. '.repeat(100)}`, findings: [{ id: 'F1', severity: 'minor', title: 'A finding', detail: 'x'.repeat(1500) }], findingCount: 1, attempt: 1 },
        verdict: { outcome: 'pass', reason: 'The runner reported it done.', checks: [{ name: 'task_complete', passed: true, detail: 'y'.repeat(120) }], decidedAt: at(i) },
      } : {}),
    } as unknown as Task)),
    conversationHistory: Array.from({ length: messages }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: `Message ${i}. ${'Some words. '.repeat(80)}`, timestamp: at(Math.floor(i * (total / messages))),
    })) as LegacyPlanState['conversationHistory'],
    researchLog: Array.from({ length: steps }, (_, i) => ({
      id: `step-${i}`, tool: 'read_file', args: `{"path":"file-${i}"}`, result: `Result ${i}. ${'z'.repeat(3400)}`, success: true, outcome: 'success', toolCallId: `call-${i}`, timestamp: at(Math.floor(i * stepEvery)),
    })) as LegacyPlanState['researchLog'],
  };
}
