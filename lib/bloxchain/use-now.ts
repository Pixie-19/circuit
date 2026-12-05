"use client";

import { useSyncExternalStore } from "react";

/**
 * A clock for deciding whether a result is stale.
 *
 * `Date.now()` cannot be called while rendering (React requires render to be
 * pure), so time comes in through `useSyncExternalStore`: one shared interval
 * updates a cached value and tells subscribers. The interval only runs while at
 * least one component is subscribed.
 *
 * The server snapshot (and the instant before the first subscription) is 0,
 * which every freshness check treats as "stale", the safe direction.
 */
const TICK_MS = 5000;

let snapshot = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  snapshot = Date.now();
  if (timer === undefined) {
    timer = setInterval(() => {
      snapshot = Date.now();
      listeners.forEach((notify) => notify());
    }, TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

export function useNow(): number {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => 0,
  );
}
