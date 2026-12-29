import React from 'react';
import { StartWays } from '../../design/agentReady';

interface GetStartedProps {
  hostPlatform?: string;
  onConfigure: () => void;
  /** Open a web page in the user's browser: a desktop window does not follow a link itself. */
  onOpenLink: (url: string) => void;
}

/**
 * First-run state shown when nothing can plan yet: no coding agent on PATH and
 * no API key. What a run would do is left to the screen after it, since
 * nothing can run from here, and the chat looks for an agent by itself.
 */
export default function GetStarted({ hostPlatform, onConfigure, onOpenLink }: GetStartedProps) {
  return (
    <div className="empty-state get-started">
      <StartWays platform={hostPlatform} onAddKey={onConfigure} onOpenLink={onOpenLink} />
    </div>
  );
}
