import { describe, expect, it } from 'vitest';
import { findEarliestLoadedThreadReplyByCacheOrder } from './threadPaginationUtils';

// Minimal MatrixEvent-like stub for testing
const makeEvent = (eventId: string, threadRootId: string | undefined, ts: number) => ({
  getId: () => eventId,
  getTs: () => ts,
  threadRootId,
});

describe('findEarliestLoadedThreadReplyByCacheOrder', () => {
  const threadId = '$root';

  it('returns the reply with the lowest timestamp', () => {
    const events = [
      makeEvent('$root', undefined, 100),
      makeEvent('$reply-b', '$root', 300),
      makeEvent('$reply-a', '$root', 200),
    ];
    const result = findEarliestLoadedThreadReplyByCacheOrder(events as any, threadId);
    expect(result?.getId()).toBe('$reply-a');
  });

  it('uses event id as tie-breaker for same-timestamp replies', () => {
    const events = [
      makeEvent('$root', undefined, 100),
      makeEvent('$c', '$root', 200),
      makeEvent('$a', '$root', 200),
      makeEvent('$b', '$root', 200),
    ];
    const result = findEarliestLoadedThreadReplyByCacheOrder(events as any, threadId);
    // Lexicographically smallest event id wins
    expect(result?.getId()).toBe('$a');
  });

  it('breaks a tie the way the cache sorts event IDs, by code unit', () => {
    // The cache (IndexedDB) puts '$B' before '$a'; a locale-aware comparison would not.
    const events = [makeEvent('$a', '$root', 200), makeEvent('$B', '$root', 200)];
    const result = findEarliestLoadedThreadReplyByCacheOrder(events as any, threadId);
    expect(result?.getId()).toBe('$B');
  });

  it('excludes the thread root from selection', () => {
    const events = [makeEvent('$root', undefined, 50), makeEvent('$reply', '$root', 200)];
    const result = findEarliestLoadedThreadReplyByCacheOrder(events as any, threadId);
    expect(result?.getId()).toBe('$reply');
  });

  it('returns undefined when there are no replies', () => {
    const events = [makeEvent('$root', undefined, 100)];
    const result = findEarliestLoadedThreadReplyByCacheOrder(events as any, threadId);
    expect(result).toBeUndefined();
  });

  it('returns undefined for an empty events array', () => {
    const result = findEarliestLoadedThreadReplyByCacheOrder([], threadId);
    expect(result).toBeUndefined();
  });

  it('skips events without an id', () => {
    const events = [
      { getId: () => undefined, getTs: () => 100, threadRootId: '$root' },
      makeEvent('$reply', '$root', 200),
    ];
    const result = findEarliestLoadedThreadReplyByCacheOrder(events as any, threadId);
    expect(result?.getId()).toBe('$reply');
  });

  it('skips events that do not belong to the thread', () => {
    const events = [
      makeEvent('$other-thread-reply', '$different-root', 50),
      makeEvent('$reply', '$root', 200),
    ];
    const result = findEarliestLoadedThreadReplyByCacheOrder(events as any, threadId);
    expect(result?.getId()).toBe('$reply');
  });
});
