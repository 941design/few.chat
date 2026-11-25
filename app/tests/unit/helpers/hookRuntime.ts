/**
 * A minimal React hook runtime for node tests (no jsdom, no renderer package): renders a function component
 * repeatedly, runs its effects after each render, applies state updates, and settles async work. Used with
 * `vi.mock('react', ...)` to drive context providers (their effects run, which `renderToStaticMarkup` does not).
 */
type Slot = { v?: unknown; deps?: readonly unknown[]; cleanup?: unknown; ref?: { current: unknown }; memo?: unknown };

export class HookRuntime {
  static current: HookRuntime | null = null;
  private slots: Slot[] = [];
  private i = 0;
  private dirty = false;
  private pending: Array<() => void> = [];
  output: unknown;

  constructor(private readonly component: (props: never) => unknown, public props: Record<string, unknown>) {}

  useState = (init: unknown) => {
    const slot = (this.slots[this.i] ??= { v: typeof init === 'function' ? (init as () => unknown)() : init });
    this.i++;
    return [slot.v, (update: unknown) => {
      const next = typeof update === 'function' ? (update as (prev: unknown) => unknown)(slot.v) : update;
      if (!Object.is(next, slot.v)) { slot.v = next; this.dirty = true; }
    }];
  };
  useRef = (init: unknown) => {
    const slot = (this.slots[this.i] ??= { ref: { current: init } });
    this.i++;
    return slot.ref!;
  };
  private changed(slot: Slot, deps: readonly unknown[] | undefined) {
    return !slot.deps || !deps || deps.length !== slot.deps.length || deps.some((d, k) => !Object.is(d, slot.deps![k]));
  }
  useEffect = (effect: () => unknown, deps?: readonly unknown[]) => {
    const slot = (this.slots[this.i] ??= {});
    this.i++;
    if (!this.changed(slot, deps)) return;
    slot.deps = deps;
    this.pending.push(() => {
      if (typeof slot.cleanup === 'function') (slot.cleanup as () => void)();
      slot.cleanup = effect();
    });
  };
  useMemo = (factory: () => unknown, deps?: readonly unknown[]) => {
    const slot = (this.slots[this.i] ??= {});
    this.i++;
    if (this.changed(slot, deps)) { slot.memo = factory(); slot.deps = deps; }
    return slot.memo;
  };
  useCallback = (fn: unknown, deps?: readonly unknown[]) => this.useMemo(() => fn, deps);

  render(): unknown {
    for (let round = 0; round < 25; round++) {
      this.dirty = false;
      this.i = 0;
      const previous = HookRuntime.current;
      HookRuntime.current = this;
      try { this.output = this.component(this.props as never); } finally { HookRuntime.current = previous; }
      const effects = this.pending.splice(0);
      for (const run of effects) run();
      if (!this.dirty && !effects.length) break;
    }
    return this.output;
  }

  /** Lets async work (storage reads) land and re-renders until nothing changes. */
  async settle(): Promise<unknown> {
    for (let k = 0; k < 20; k++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (this.dirty) this.render();
    }
    return this.render();
  }

  unmount() {
    for (const slot of this.slots) if (typeof slot.cleanup === 'function') (slot.cleanup as () => void)();
  }
}

/** The hook functions to put behind `vi.mock('react')`, dispatching to the runtime that is rendering. */
export const dispatchedHooks = {
  useState: (init: unknown) => HookRuntime.current!.useState(init),
  useRef: (init: unknown) => HookRuntime.current!.useRef(init),
  useEffect: (effect: () => unknown, deps?: readonly unknown[]) => HookRuntime.current!.useEffect(effect, deps),
  useMemo: (factory: () => unknown, deps?: readonly unknown[]) => HookRuntime.current!.useMemo(factory, deps),
  useCallback: (fn: unknown, deps?: readonly unknown[]) => HookRuntime.current!.useCallback(fn, deps),
};
