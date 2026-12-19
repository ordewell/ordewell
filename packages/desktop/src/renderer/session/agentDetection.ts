import { AgentDetection as DaemonAgentDetection } from '@ordewell/ui/host';
import { electronTransport } from './electronTransport';

/** ui's agent detection over main's daemon bridge: the one the window's session host builds, for a test to drive alone. */
export class AgentDetection extends DaemonAgentDetection {
  constructor(...args: ConstructorParameters<typeof DaemonAgentDetection> extends [unknown, ...infer Rest] ? Rest : never) {
    super(electronTransport, ...args);
  }
}
