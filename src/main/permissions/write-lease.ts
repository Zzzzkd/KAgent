/** One writer per application process, including overlapping workspace roots. */
export class WriteLease {
  private tail: Promise<void> = Promise.resolve();

  async acquire(signal?: AbortSignal): Promise<() => void> {
    const previous = this.tail;
    let release!: () => void;
    const mine = new Promise<void>(resolve => { release = resolve; });
    this.tail = previous.then(() => mine);
    if (!signal) { await previous; return release; }
    if (signal.aborted) { release(); throw new Error('Write lease cancelled'); }
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new Error('Write lease cancelled'));
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      await Promise.race([previous, cancelled]);
      if (signal.aborted) throw new Error('Write lease cancelled');
      return release;
    } catch (error) { release(); throw error; }
    finally { signal.removeEventListener('abort', abort); }
  }
}

export const applicationWriteLease = new WriteLease();
