/**
 * Run `work`, then wait until at least `minMs` have elapsed since the start (also when `work` throws), so the observable response
 * time does not depend on which branch of the work ran (account-enumeration timing oracle). `minMs <= 0` disables the padding.
 * The floor must comfortably exceed the slowest legitimate branch; the work itself is never shortened.
 */
export async function withMinimumDuration<T>(minMs: number, work: () => Promise<T>, now: () => number = Date.now, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<T> {
  const started = now();
  const settle = async () => {
    const remaining = minMs - (now() - started);
    if (minMs > 0 && remaining > 0) await sleep(remaining);
  };
  try {
    const out = await work();
    await settle();
    return out;
  } catch (e) {
    await settle();
    throw e;
  }
}
