import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';

const scrollMemory = new Map<string, ScrollAnchorMemory>();

export function getThreadNavScrollMemory(userId: string): ScrollAnchorMemory {
  let memory = scrollMemory.get(userId);
  if (!memory) {
    memory = new Map();
    scrollMemory.set(userId, memory);
  }
  return memory;
}

export function clearThreadNavScrollMemory(userId: string): void {
  scrollMemory.delete(userId);
}
