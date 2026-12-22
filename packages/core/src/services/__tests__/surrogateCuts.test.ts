import { describe, expect, it, vi } from 'vitest';
import { renderPriorOutputs, summarizeOutput } from '../promptAugment';
import { researchReport } from '../taskReport';
import { fitTail } from '../TaskQuery';
import { ChatHistory, compactResearchResults, type CompactableMessage } from '../contextCompaction';
import { condense, summaryLimits, type SummaryCallRequest } from '../contextSummary';
import { describeCall, partialDigest } from '../ResearchSubagents';
import { repeatFailure } from '../harness/ordewell/repeatGuard';
import { digestTaskLog } from '../../models/TaskLog';
import { LineTail } from '../../utils/lineTail';

/** Half of a character past U+FFFF, which a model API refuses as invalid JSON. */
const halfCharacter = /\p{Surrogate}/u;

/** `units` or more of emoji, started on an even and on an odd code unit, so a cut at any fixed place splits one of the two. */
const emoji = (units: number): string[] => ['', 'x'].map((lead) => lead + '😀'.repeat(units / 2 + 10));

describe('no cut bound for a model or a transcript splits a character past U+FFFF', () => {
  it.each(emoji(20_000))('a report kept on the session', (report) => {
    const kept = summarizeOutput('', '', report).report!;
    expect(kept).not.toMatch(halfCharacter);
    expect(kept).toContain('[Report cut by Ordewell at 20000 characters');
  });

  it.each(emoji(500))('the log tail kept when there is no report', (output) => {
    expect(summarizeOutput('', output + 'x').logTail).not.toMatch(halfCharacter);
    expect(summarizeOutput('', output).logTail).not.toMatch(halfCharacter);
  });

  it.each(emoji(4_000))("a dependency's report, and the count of what was left out", (report) => {
    const text = renderPriorOutputs([{ label: '1', title: 'A', reviewReason: '', report, logTail: '' }]);
    expect(text).not.toMatch(halfCharacter);
    const [, left] = /\(report cut here: (\d+) more characters\)/.exec(text)!;
    const kept = (text.split('(report cut here')[0].match(/x|😀/gu) ?? []).join('');
    expect(kept.length + Number(left)).toBe(report.length);
  });

  it.each(emoji(4_000))('a report a run update quotes', (report) => {
    const text = researchReport({ status: 'completed', outputSummary: { reviewReason: '', report, logTail: '', capturedAt: '' } } as never, undefined);
    expect(text).not.toMatch(halfCharacter);
  });

  it.each(emoji(1_000))('the last message a retry is told of', (said) => {
    for (const text of [said, `${said}x`]) {
      expect(digestTaskLog([{ type: 'text', text } as never], 10)).not.toMatch(halfCharacter);
    }
  });

  it('a task output tail of one line longer than its budget', () => {
    const { text, trimmed } = fitTail('😀😀😀', 3);
    expect(text).toBe('😀');
    expect(trimmed).toBe(true);
  });

  it.each(emoji(2_000))('the head kept of a pruned tool output', (output) => {
    const history = new ChatHistory<CompactableMessage>([
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: output },
    ]);
    history.prune(Infinity, history.length);
    const stub = history.view()[1].content as string;
    expect(stub).toContain('output pruned');
    expect(stub).not.toMatch(halfCharacter);
  });

  it.each(emoji(2_000))('the head kept of pruned research results', (output) => {
    const pruned = compactResearchResults(`[read_file({})]\n${output}`, 100);
    expect(pruned).toContain('[... pruned');
    expect(pruned).not.toMatch(halfCharacter);
  });

  it.each(['', 'x'])('the parts a long message is condensed in, losing none of it (lead "%s")', async (lead) => {
    const limits = summaryLimits({ contextWindow: 12_000 }, 32_000, 4);
    const requests: SummaryCallRequest[] = [];
    const content = lead + '😀'.repeat(limits.inputChars);
    await condense(async (req) => {
      requests.push(req);
      return { text: '<conversation_summary>The user sent a very long run of smiling faces and asked for nothing else at all.</conversation_summary>' };
    }, { model: 'm', subject: 'history', messages: [{ role: 'user', content }], limits, current: () => true, onUsage: vi.fn() });

    for (const { input } of requests) expect(input).not.toMatch(halfCharacter);
    const read = requests.map(({ input }) => /<conversation_part[^>]*>\n([\s\S]*)\n<\/conversation_part>/.exec(input)![1]).join('');
    expect(read).toBe(`[user]\n${content}`);
  });

  it.each(emoji(200))('the line naming a call research never made', (query) => {
    expect(describeCall('grep', { query })).not.toMatch(halfCharacter);
  });

  it.each(emoji(20_000))('both ends of a partial digest', (found) => {
    for (const text of [found, `${found}x`]) {
      const digest = partialDigest(text, []);
      expect(digest).toContain('[... findings truncated ...]');
      expect(digest).not.toMatch(halfCharacter);
      expect(digest.length).toBeLessThanOrEqual(12_000);
    }
  });

  it.each(emoji(300))('the arguments a repeated call failed on', (path) => {
    expect(repeatFailure({ id: 'c', name: 'read', arguments: { path }, rawArguments: '' })).not.toMatch(halfCharacter);
  });

  it.each(emoji(20))('the end of one very long line of output', (line) => {
    for (const text of [line, `${line}x`]) {
      const tail = new LineTail({ keepChars: 1000, showChars: 20 });
      tail.append(text);
      expect(tail.read((t) => t)).not.toMatch(halfCharacter);
    }
  });
});
