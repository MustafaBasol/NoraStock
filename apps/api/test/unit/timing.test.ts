import { describe, expect, it } from 'vitest';
import { withMinimumDuration } from '../../src/lib/timing.js';

describe('withMinimumDuration (L9 timing floor)', () => {
  it('waits for the remaining time on success and on failure, never longer', async () => {
    let t = 1000;
    const sleeps: number[] = [];
    const now = () => t;
    const sleep = async (ms: number) => { sleeps.push(ms); t += ms; };
    expect(await withMinimumDuration(400, async () => { t += 100; return 'ok'; }, now, sleep)).toBe('ok');
    expect(sleeps).toEqual([300]);
    await expect(withMinimumDuration(400, async () => { t += 50; throw new Error('boom'); }, now, sleep)).rejects.toThrow('boom');
    expect(sleeps).toEqual([300, 350]);
  });

  it('does not sleep when the work already exceeded the floor or the floor is 0', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const now = () => t;
    const sleep = async (ms: number) => { sleeps.push(ms); };
    await withMinimumDuration(100, async () => { t += 500; }, now, sleep);
    await withMinimumDuration(0, async () => undefined, now, sleep);
    expect(sleeps).toEqual([]);
  });
});
