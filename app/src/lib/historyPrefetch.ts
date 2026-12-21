type Entry<T> = {
  pending: Promise<T>;
  timer?: ReturnType<typeof setTimeout>;
};

// A list can disappear before its detail view mounts. Keep a short-lived
// handoff across that transition, without caching normal foreground reads.
export class HistoryPrefetch<T> {
  private entries = new Map<string, Entry<T>>();

  invalidate(key?: string) {
    if (key === undefined) {
      for (const entry of this.entries.values()) clearTimeout(entry.timer);
      this.entries.clear();
    } else {
      clearTimeout(this.entries.get(key)?.timer);
      this.entries.delete(key);
    }
  }

  async warm(key: string, read: () => Promise<T>, usable = (_: T) => true) {
    const existing = this.entries.get(key);
    if (existing) return existing.pending.then(() => {}, () => {});
    const entry: Entry<T> = { pending: Promise.resolve().then(read) };
    this.entries.set(key, entry);
    try {
      const value = await entry.pending;
      if (this.entries.get(key) !== entry) return;
      if (!usable(value)) this.invalidate(key);
      else entry.timer = setTimeout(() => this.invalidate(key), 30_000);
    } catch {
      if (this.entries.get(key) === entry) this.invalidate(key);
    }
  }

  async open(key: string, read: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(key);
    if (entry) {
      try {
        const value = await entry.pending;
        // A write, account change or failed relay response can invalidate
        // this snapshot while the underlying read is still in progress.
        if (this.entries.get(key) === entry) return value;
      } catch {
        // Retry through the normal foreground path.
      }
    }
    return read();
  }
}
