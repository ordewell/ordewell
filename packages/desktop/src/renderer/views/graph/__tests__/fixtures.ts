import { createTask, type RunTask } from '@ordewell/core';
import { graphNodes, planShape, type GraphContext, type GraphNode, type PlanShape } from '../graphModel';

/** A task as the run holds it: the plan's fields with the run's own on top. */
export function runTask(fields: Partial<RunTask> & { id: string; order: number }): RunTask {
  const { id, order } = fields;
  return { ...createTask({ id, order, title: `Task ${order}` }), subtasks: [], ...fields } as RunTask;
}

export function shapeOf(tasks: readonly RunTask[]): PlanShape {
  const read = planShape(tasks);
  if (!read.ok) throw new Error(read.reason);
  return read.shape;
}

/** Every task of a plan as the graph reads it. */
export const nodesOf = (tasks: readonly RunTask[], ctx: GraphContext = { handoffPending: false }): GraphNode[] =>
  graphNodes(tasks, shapeOf(tasks), tasks.map(({ id }) => id), ctx);
