import { describe, it, expect, vi } from 'vitest';
import { TASK_TOOLS, plannerToolSet, toolListing, type TaskCompleteArgs } from '../tools';

/**
 * What a runner reads when `task_complete` refuses its arguments (ADR-0047).
 * A runner that cut its summary to 380 characters could not tell why a
 * 1600-to-9000-character call was refused; the refusal named the field and the
 * limit but not what arrived, and said nothing about the tool-call markup that
 * had leaked `findings` and `report` into the string.
 */

const taskComplete = TASK_TOOLS.find((t) => t.name === 'task_complete')!;
const context = { signal: new AbortController().signal };

async function call(args: unknown) {
  const handler = { taskComplete: vi.fn(async (_args: TaskCompleteArgs) => ({ text: 'recorded' })) };
  const reply = await taskComplete.call(handler, args, context);
  return { ...reply, handler };
}

describe('task_complete length refusals', () => {
  it('names the received length and the leaked parameters when markup swallowed findings and report', async () => {
    const body = 'x'.repeat(8000);
    const summary = `Short summary.\n${'s'.repeat(370)}</parameter>\n<parameter name="findings">${body}</parameter>\n<parameter name="report">${body}`;

    const { text, isError, handler } = await call({ status: 'done', summary });

    expect(isError).toBe(true);
    expect(text).toContain(`summary is ${summary.length} characters; the limit is 1500`);
    expect(text).toContain('leaked tool-call markup');
    expect(text).toContain('"findings"');
    expect(text).toContain('"report"');
    expect(text).toMatch(/separate arguments/);
    expect(handler.taskComplete).not.toHaveBeenCalled();
  });

  it('names the received length of a plain oversized summary, with no markup hint', async () => {
    const summary = 's'.repeat(1900);

    const { text, isError } = await call({ status: 'done', summary });

    expect(isError).toBe(true);
    expect(text).toContain(`summary is 1900 characters; the limit is 1500, 400 over: cut at least 400 characters`);
    expect(text).not.toMatch(/leaked/i);
  });

  it('accepts a summary of exactly 1500 characters', async () => {
    const summary = 's'.repeat(1500);

    const { isError, handler } = await call({ status: 'done', summary });

    expect(isError).toBeFalsy();
    expect(handler.taskComplete).toHaveBeenCalledTimes(1);
  });

  it('names the received length of an oversized report', async () => {
    const report = 'r'.repeat(20_001);

    const { text, isError } = await call({ status: 'done', summary: 'Short', report });

    expect(isError).toBe(true);
    expect(text).toContain(`report is 20001 characters; the limit is 20000`);
    expect(text).not.toMatch(/leaked/i);
  });

  it("names a finding's field by its path and received length", async () => {
    const title = 't'.repeat(221);

    const { text, isError } = await call({ status: 'done', summary: 'Short', findings: [{ severity: 'major', title }] });

    expect(isError).toBe(true);
    expect(text).toContain(`findings[0].title is 221 characters; the limit is 200, 21 over: cut at least 21 characters`);
  });

  it('counts the items of an oversized list', async () => {
    const artifacts = Array.from({ length: 21 }, (_, i) => ({ kind: 'file', path: `src/${i}.ts` }));

    const { text, isError } = await call({ status: 'done', summary: 'Short', artifacts });

    expect(isError).toBe(true);
    expect(text).toContain(`artifacts is 21 items; the limit is 20`);
  });

  it('says by how much a summary is over, and where the rest belongs, so one retry is enough', async () => {
    const { text } = await call({ status: 'done', summary: 's'.repeat(1651) });

    expect(text).toContain('summary is 1651 characters; the limit is 1500');
    expect(text).toMatch(/151 (characters )?over/);
    expect(text).toMatch(/cut at least 151 characters/i);
    expect(text).toContain('report');
  });

  it('says by how many items a list is over', async () => {
    const artifacts = Array.from({ length: 23 }, (_, i) => ({ kind: 'file', path: `src/${i}.ts` }));

    const { text } = await call({ status: 'done', summary: 'Short', artifacts });

    expect(text).toContain('artifacts is 23 items; the limit is 20');
    expect(text).toMatch(/3 over/);
    expect(text).toMatch(/drop at least 3 items/i);
  });
});

/**
 * One in five attempts was refused for a few characters, each a whole call
 * more. The limits told stay; a text up to a tenth over is taken as it is.
 */
describe('task_complete takes a text slightly over its limit', () => {
  const finding = (over: { title?: string; detail?: string }) => ({ severity: 'major', title: 'A race', ...over });

  it.each([
    ['a summary', 1650, (text: string) => ({ summary: text })],
    ['a title', 220, (text: string) => ({ summary: 'Short', findings: [finding({ title: text })] })],
    ['a detail', 2200, (text: string) => ({ summary: 'Short', findings: [finding({ detail: text })] })],
  ])('takes %s of up to %i characters whole, and refuses one more', async (_what, most, args) => {
    const text = `${'x'.repeat(most - 1)}.`;

    const { isError, handler } = await call({ status: 'done', ...args(text) });

    expect(isError).toBeFalsy();
    expect(handler.taskComplete.mock.calls[0][0]).toMatchObject(args(text));
    expect((await call({ status: 'done', ...args(`${text}.`) })).isError).toBe(true);
  });

  it("takes a subplanner's summary the same way, and tells it the same limit", async () => {
    const report = plannerToolSet({ subplanner: true }).find((t) => t.name === 'task_complete')!;
    const send = (length: number) => report.call({ taskComplete: async () => ({ text: 'recorded' }) } as never, { status: 'done', summary: 's'.repeat(length) }, context);

    expect((await send(1650)).isError).toBeFalsy();
    expect((await send(1651)).text).toContain('summary is 1651 characters; the limit is 1500, 151 over');
    expect((report.inputSchema as unknown as { properties: { summary: { maxLength: number } } }).properties.summary.maxLength).toBe(1500);
  });

  it('leaves the limits no text was refused for as they were', async () => {
    for (const args of [{ report: 'r'.repeat(20_001) }, { commit: { subject: 'S'.repeat(101) } }, { commit: { subject: 'S', body: 'b'.repeat(501) } }]) {
      expect((await call({ status: 'done', summary: 'Short', ...args })).isError).toBe(true);
    }
  });

  // The shape of the 255 length refusals a study of finished tasks counted: how far over each text was, in tenths of a percent of its limit.
  it('takes 193 of 255 texts refused before, spread as the study found them', async () => {
    const spread = [...Array.from({ length: 160 }, (_, i) => 1 + (i % 50)), ...Array.from({ length: 33 }, (_, i) => 51 + (i % 50)), ...Array.from({ length: 22 }, (_, i) => 105 + i * 4), ...Array.from({ length: 40 }, (_, i) => 210 + i * 50)];
    const fields = [
      [1500, (text: string) => ({ summary: text })],
      [200, (text: string) => ({ summary: 'Short', findings: [finding({ title: text })] })],
      [2000, (text: string) => ({ summary: 'Short', findings: [finding({ detail: text })] })],
    ] as const;
    const replies = await Promise.all(spread.map((over, i) => {
      const [limit, args] = fields[i % 3];
      return call({ status: 'done', ...args('x'.repeat(limit + Math.max(1, Math.floor((limit * over) / 1000)))) });
    }));

    expect(replies).toHaveLength(255);
    expect(replies.filter((reply) => !reply.isError)).toHaveLength(193);
  });
});

describe('task_complete states its limits before the call', () => {
  const listed = taskComplete.inputSchema as unknown as { properties: { summary: { maxLength: number }; findings: { items: { properties: Record<'title' | 'detail', { maxLength: number }> } } } };

  it('lists the limits it tells, not the ones it refuses from', () => {
    const { title, detail } = listed.properties.findings.items.properties;
    expect([listed.properties.summary.maxLength, title.maxLength, detail.maxLength]).toEqual([1500, 200, 2000]);
  });

  const schema = taskComplete.inputSchema as unknown as { properties: Record<string, { description?: string }> };

  it('says what a call over a limit comes to, and puts the summary\'s limit in its field alone', () => {
    expect(taskComplete.description).toMatch(/A call over a limit is refused whole/);
    expect(taskComplete.description).not.toContain('1500');
    expect(schema.properties.summary.description).toContain('1500');
  });

  it.each([
    ['findings', '50'],
    ['artifacts', '20'],
    ['report', '20000'],
  ])('puts the %s limit in the field description', (field, limit) => {
    expect(schema.properties[field].description).toContain(limit);
  });

  it('puts the commit\'s limits in the descriptions of its fields', () => {
    const { subject, body } = (schema.properties.commit as { properties: Record<string, { description?: string }> }).properties;
    expect(subject.description).toMatch(/at most 100 characters, best 72 or fewer, in the imperative mood/);
    expect(body.description).toMatch(/at most 500 characters\. No trailers/);
  });
});

describe('what task_complete says as it is called', () => {
  // A runner reads the parameter's description as it fills the parameter, the
  // prompt long behind it: there, the limit and where the rest goes.
  const properties = toolListing([taskComplete])[0]?.inputSchema.properties as Record<string, { description?: string }>;

  it('states the summary limit, that a longer one is refused, and where the rest goes', () => {
    expect(properties.summary?.description).toMatch(/at most 1500 characters.*refused.*findings.*report/i);
  });

  it('says blocked is an outside obstacle, not how much work remains', () => {
    expect(properties.status?.description).toMatch(/'blocked'.*obstacle outside your control, never .*how much work remains/);
  });
});
