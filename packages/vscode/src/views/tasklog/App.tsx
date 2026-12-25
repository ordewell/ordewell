import { MermaidContext, TaskLogApp, TaskLogBridgeContext, type TaskLogBridge } from '@ordewell/ui';
import { renderMermaid } from '@ordewell/ui/mermaid';
import { vscodeBridge } from '../vscodeBridge';

// Module-level so every render hands the task log the same bridge: its
// listeners are keyed to it and would resubscribe on a new one.
const bridge: TaskLogBridge = vscodeBridge();

/** The task log as the VS Code webview draws it. */
export default function App() {
  return (
    <MermaidContext.Provider value={renderMermaid}>
      <TaskLogBridgeContext.Provider value={bridge}>
        <TaskLogApp />
      </TaskLogBridgeContext.Provider>
    </MermaidContext.Provider>
  );
}
