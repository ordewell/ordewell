import { describe, expect, it } from 'vitest';
import { planEditChain } from '../planEditChain';

/** A daemon's revision check: an edit lands only on the plan it names, and moves it on. */
function daemon() {
  let at = 0;
  const named: (string | undefined)[] = [];
  const edit = async (revision: string | undefined) => {
    named.push(revision);
    if (revision !== `r${at}`) throw new Error('plan_outdated');
    at += 1;
    return { revision: `r${at}` };
  };
  return { edit, named, moveElsewhere: () => { at += 1; } };
}

describe('planEditChain', () => {
  it('names the plan its own edit left for one made before that edit was answered', async () => {
    const { edit, named } = daemon();
    const send = planEditChain();

    await Promise.all([send('r0', edit), send('r0', edit), send('r0', edit)]);

    expect(named).toEqual(['r0', 'r1', 'r2']);
  });

  it('still lets another client\'s change refuse the edit', async () => {
    const { edit, moveElsewhere } = daemon();
    const send = planEditChain();
    await send('r0', edit);
    moveElsewhere();

    await expect(send('r0', edit)).rejects.toThrow('plan_outdated');
  });

  it('sends the plan an edit was made on once its view moved past this client\'s own', async () => {
    const { edit, named, moveElsewhere } = daemon();
    const send = planEditChain();
    await send('r0', edit);
    moveElsewhere();

    await send('r2', edit);

    expect(named).toEqual(['r0', 'r2']);
  });

  it('goes on after a refused edit', async () => {
    const { edit, moveElsewhere } = daemon();
    const send = planEditChain();
    moveElsewhere();
    await expect(send('r0', edit)).rejects.toThrow();

    await expect(send('r1', edit)).resolves.toEqual({ revision: 'r2' });
  });
});
