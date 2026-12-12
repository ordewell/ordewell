import { describe, expect, it } from 'vitest';
import { fromTranscript } from '../transcript';

const userTexts = (view: ReturnType<typeof fromTranscript>) => view.blocks.flatMap((b) => (b.type === 'message' && b.role === 'user' ? [b.text] : []));

describe('a reloaded conversation', () => {
  it('leaves a queued message to the queue, which draws it', () => {
    const view = fromTranscript([], undefined, undefined, [
      { id: 'a', source: 'user', text: 'queued', timestamp: 't', queued: true, sender: { client: 'laptop' } },
    ]);
    expect(userTexts(view)).toEqual([]);
  });

  it('draws a waiting input saved before the queue existed, as it did', () => {
    const view = fromTranscript([], undefined, undefined, [{ id: 'a', source: 'user', text: 'from before', timestamp: 't' }]);
    expect(userTexts(view)).toEqual(['from before']);
  });
});
