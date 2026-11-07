import { describe, expect, it } from 'vitest';
import { WriteLease } from '../../../src/main/permissions/write-lease';

describe('application write lease', () => {
  it('serializes overlapping writers and releases a cancelled waiter', async () => {
    const lease = new WriteLease();
    const order: string[] = [];
    const releaseFirst = await lease.acquire();
    const abort = new AbortController();
    const cancelled = lease.acquire(abort.signal).then(() => order.push('wrong'), () => order.push('cancelled'));
    const next = lease.acquire().then(release => { order.push('next'); release(); });
    await Promise.resolve();
    expect(order).toEqual([]);
    abort.abort();
    await cancelled;
    expect(order).toEqual(['cancelled']);
    releaseFirst();
    await next;
    expect(order).toEqual(['cancelled', 'next']);
  });
});
