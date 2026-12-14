import { useEffect, useRef } from 'react';
import type { ShortcutId } from './shortcuts';

/**
 * Performs a shortcut's action. Returns false when the action is not available now (no thread
 * open, nothing to move to), so the key keeps its browser meaning.
 */
export type ShortcutHandler = (event: KeyboardEvent) => boolean;

type Registration = { ref: { current: ShortcutHandler }; priority: number };

const handlers = new Map<ShortcutId, Registration[]>();

export const hasShortcutHandler = (id: ShortcutId): boolean => (handlers.get(id)?.length ?? 0) > 0;

/**
 * Runs the handlers of `id`, highest priority first, until one acts. At equal priority the most
 * recent registration runs first. True when one acted.
 */
export const runShortcut = (id: ShortcutId, event: KeyboardEvent): boolean =>
  [...(handlers.get(id) ?? [])]
    .reverse()
    .sort((a, b) => b.priority - a.priority)
    .some(({ ref }) => ref.current(event));

/** Gives the shortcut `id` its action while the calling component is mounted and `enabled`. */
export const useShortcut = (
  id: ShortcutId,
  handler: ShortcutHandler,
  enabled = true,
  { priority = 0 }: { priority?: number } = {}
): void => {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!enabled) return undefined;
    const registration = { ref, priority };
    const stack = handlers.get(id) ?? [];
    stack.push(registration);
    handlers.set(id, stack);
    return () => {
      const remaining = (handlers.get(id) ?? []).filter((entry) => entry !== registration);
      if (remaining.length > 0) handlers.set(id, remaining);
      else handlers.delete(id);
    };
  }, [enabled, id, priority]);
};
