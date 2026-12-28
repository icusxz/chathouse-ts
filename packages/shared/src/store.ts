export type StoreListener = () => void;
export type EqualityFn<T> = (a: T, b: T) => boolean;

/**
 * Shallow equality helper suitable for React `useSyncExternalStore` selectors
 * returning plain objects or arrays.
 */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !Object.is(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Minimal zero-dependency external store compatible with React 18/19 `useSyncExternalStore`.
 *
 * Supports **topic-keyed subscriptions** so updates to one channel, message, or comment
 * only wake listeners subscribed to that exact topic—eliminating cascade re-renders.
 */
export class TopicStore<TState> {
  private state: TState;
  private version = 0;
  private readonly globalListeners = new Set<StoreListener>();
  private readonly topicListeners = new Map<string, Set<StoreListener>>();

  constructor(initialState: TState) {
    this.state = initialState;
  }

  getSnapshot(): TState {
    return this.state;
  }

  getState(): TState {
    return this.state;
  }

  getVersion(): number {
    return this.version;
  }

  /** Subscribes to every state change. */
  subscribeAll = (listener: StoreListener): (() => void) => {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  };

  /** Subscribes to a specific slice key (e.g. `channel:123`, `typing:123`, `comment:42`). */
  subscribeTopic(topic: string, listener: StoreListener): () => void {
    let set = this.topicListeners.get(topic);
    if (!set) {
      set = new Set();
      this.topicListeners.set(topic, set);
    }
    set.add(listener);
    return () => {
      const existing = this.topicListeners.get(topic);
      if (!existing) return;
      existing.delete(listener);
      if (existing.size === 0) {
        this.topicListeners.delete(topic);
      }
    };
  }

  /** Subscribes to multiple slice topics cleanly with a single unsubscribe handle. */
  subscribeTopics(
    topics: readonly string[],
    listener: StoreListener,
  ): () => void {
    const unsubs = topics.map((t) => this.subscribeTopic(t, listener));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }

  /**
   * Mutates state and notifies only listeners subscribed to `topics` (plus global listeners).
   * Passing `"*"` notifies every topic listener (used on full reset / logout).
   */
  update(
    updater: (prev: TState) => TState,
    topics: readonly string[] | "*",
  ): void;
  update(
    topics: readonly string[] | "*",
    updater: (prev: TState) => TState,
  ): void;
  update(
    first: ((prev: TState) => TState) | readonly string[] | "*",
    second: readonly string[] | "*" | ((prev: TState) => TState),
  ): void {
    const updater =
      typeof first === "function"
        ? first
        : (second as (prev: TState) => TState);
    const topics =
      typeof first === "function"
        ? (second as readonly string[] | "*")
        : (first as readonly string[] | "*");
    const next = updater(this.state);
    if (Object.is(next, this.state)) return;
    this.state = next;
    this.version += 1;
    this.notify(topics);
  }

  notify(topics: readonly string[] | "*"): void {
    const notified = new Set<StoreListener>();
    if (topics === "*") {
      for (const set of this.topicListeners.values()) {
        for (const fn of set) notified.add(fn);
      }
    } else {
      for (const topic of topics) {
        const set = this.topicListeners.get(topic);
        if (!set) continue;
        for (const fn of set) notified.add(fn);
      }
    }
    for (const fn of this.globalListeners) notified.add(fn);
    for (const fn of notified) {
      fn();
    }
  }
}
