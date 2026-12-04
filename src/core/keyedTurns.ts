/**
 * One operation per key at a time, in the order asked: each runs after
 * everything queued under its key settles, whether that settled or failed,
 * so one failure never holds the key's later work. The home and a computer
 * that runs work keep their working-copy steps and a task's files sent in
 * pieces with it (docs/helper.md, "A new feature").
 */
export class KeyedTurns {
  private readonly chains = new Map<string, Promise<unknown>>();

  run<T>(key: string, run: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(key) ?? Promise.resolve()).then(run, run);
    const settled = next.catch(() => undefined);
    this.chains.set(key, settled);
    // The key is let go once its last queued operation settles, so the map
    // holds only keys with work still waiting.
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return next;
  }

  /** Settles once every operation queued so far has. */
  async idle(): Promise<void> {
    await Promise.all(this.chains.values());
  }
}
