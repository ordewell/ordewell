import { uiText } from '@ordewell/core/plan-utils';
import type { GraphNode } from './graphModel';

export type NodeCommandId = 'login' | 'subplanner' | 'message' | 'stop' | 'retry' | 'skip' | 'diff' | 'fold';

export interface NodeCommand {
  id: NodeCommandId;
  label: string;
}

/**
 * What the context menu offers a node: only what applies to it now, decided
 * by the row view the List's card is drawn from, so a command is on a node
 * exactly when it is on that card. Structure (add, remove, rewire) is not
 * here: the canvas cannot edit it.
 */
export function nodeCommands(node: GraphNode, expanded: boolean, subplanner = false): NodeCommand[] {
  const commands: NodeCommand[] = [];
  // A signed-out agent's own way in is the first fix a failed task has.
  if (node.signIn) commands.push({ id: 'login', label: node.signIn.action === 'key' ? uiText('Set API key…') : uiText('Log in') });
  if (subplanner) commands.push({ id: 'subplanner', label: uiText('Open subplanner') });
  if (node.row.chatAvailable) commands.push({ id: 'message', label: uiText('Message') });
  if (node.actions.includes('cancel')) commands.push({ id: 'stop', label: uiText('Stop') });
  if (node.actions.includes('retry')) commands.push({ id: 'retry', label: uiText('Retry') });
  if (node.actions.includes('skip')) commands.push({ id: 'skip', label: uiText('Skip') });
  if (node.task.isolation && node.task.isolation.state !== 'none') commands.push({ id: 'diff', label: uiText('Open diff') });
  if (node.fold) commands.push({ id: 'fold', label: expanded ? uiText('Fold subtasks') : uiText('Expand subtasks') });
  return commands;
}
