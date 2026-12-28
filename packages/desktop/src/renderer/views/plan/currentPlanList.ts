import { planList } from '@ordewell/core/plan-utils';
import type { PlanList, SurfaceTask } from '@ordewell/core';
import type { DaemonHost } from '../../session/DaemonHost';

/** What each host's list was last read from: a session says it changed with every word its planner streams. */
const read = new WeakMap<DaemonHost, { of: readonly unknown[]; list: PlanList<SurfaceTask> | undefined }>();

/** The plan as the List groups it, read once for each change: the panel's header and the graph go by the same one. */
export function currentPlanList(host: DaemonHost): PlanList<SurfaceTask> | undefined {
  const { state, children } = host.getSnapshot();
  const { plan, run } = state;
  const plans = state.runSettings?.delegationOffered ? children : undefined;
  const of = [plan, run, plans];
  const last = read.get(host);
  if (last && last.of.every((one, i) => one === of[i])) return last.list;
  const list = plan && plan.tasks.length > 0 ? planList<SurfaceTask>({ tasks: plan.tasks, run, plans }) : undefined;
  read.set(host, { of, list });
  return list;
}
