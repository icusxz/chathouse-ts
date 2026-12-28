import { useCallback, useRef, useSyncExternalStore } from "react";
import {
  shallowEqual,
  type EqualityFn,
  type TopicStore,
} from "@chathouse/shared/internal";

/**
 * Granular `useSyncExternalStore` bridge over a `TopicStore<State>`.
 *
 * Only re-evaluates `selector` when one of `topics` mutates, and stabilizes the
 * returned snapshot using `equalityFn` (default `shallowEqual`) so components do not
 * re-render on unrelated store updates.
 */
export function useTopicSelector<State, Selected>(
  store: TopicStore<State>,
  topics: readonly string[],
  selector: (state: State) => Selected,
  equalityFn: EqualityFn<Selected> = shallowEqual,
): Selected {
  const topicsKey = topics.join("\u0000");
  const topicsRef = useRef(topics);
  topicsRef.current = topics;

  const cacheRef = useRef<{
    hasValue: boolean;
    value: Selected;
    topicsKey: string;
    store: TopicStore<State>;
  }>({
    hasValue: false,
    value: undefined as Selected,
    topicsKey,
    store,
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      store.subscribeTopics(topicsRef.current, onStoreChange),
    [store, topicsKey],
  );

  const getSnapshot = (): Selected => {
    const next = selector(store.getState());
    if (
      cacheRef.current.hasValue &&
      cacheRef.current.store === store &&
      cacheRef.current.topicsKey === topicsKey &&
      equalityFn(cacheRef.current.value, next)
    ) {
      return cacheRef.current.value;
    }
    cacheRef.current = {
      hasValue: true,
      value: next,
      topicsKey,
      store,
    };
    return next;
  };

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
