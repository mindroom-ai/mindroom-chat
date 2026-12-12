import type { VirtualItem } from '@tanstack/react-virtual';
import type { ScrollAnchorMemory } from '../scrollAnchorMemory';

type NavScrollMemory = {
  scrollOffset: number;
  measurements: VirtualItem[];
  revealKey?: string;
};

// Sign-out clears these positions without loading the navigation hooks or virtualizer.
const navScrollMemory = new Map<string, NavScrollMemory>();
const threadScrollMemory = new Map<string, ScrollAnchorMemory>();

export const makeNavScrollMemoryKey = (userId: string, navId: string): string =>
  `${userId}|${navId}`;

export const getNavScrollMemory = (key: string) => navScrollMemory.get(key);

export function saveNavScrollMemory(key: string, memory: NavScrollMemory) {
  navScrollMemory.set(key, memory);
}

/** Anchored positions for the thread lists that sit outside the main navigation viewport. */
export function getThreadNavScrollMemory(userId: string): ScrollAnchorMemory {
  let memory = threadScrollMemory.get(userId);
  if (!memory) {
    memory = new Map();
    threadScrollMemory.set(userId, memory);
  }
  return memory;
}

export function clearNavScrollMemory(userId: string) {
  threadScrollMemory.delete(userId);
  const prefix = makeNavScrollMemoryKey(userId, '');
  for (const key of navScrollMemory.keys()) {
    if (key.startsWith(prefix)) navScrollMemory.delete(key);
  }
}
