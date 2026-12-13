import { describe, expect, it } from 'vitest';
import {
  getSpaceThreadsSearchParams,
  getOutsideNeedsYouPath,
  getRoomSearchParams,
} from './pathSearchParam';

describe('getRoomSearchParams', () => {
  it('returns undefined values when params are missing', () => {
    const result = getRoomSearchParams(new URLSearchParams());

    expect(result).toEqual({
      viaServers: undefined,
      threadId: undefined,
    });
  });

  it('reads permalink and app route servers alongside the thread ID', () => {
    const result = getRoomSearchParams(
      new URLSearchParams(
        'via=relay.example&via=&via=backup.example&viaServers=matrix.org,,example.org&threadId=%24thread-root-event'
      )
    );

    expect(result).toEqual({
      viaServers: ['relay.example', 'backup.example', 'matrix.org', 'example.org'],
      threadId: '$thread-root-event',
    });
  });
});

describe('outside Needs you search parameters', () => {
  it("opens the focused space's existing All threads path", () => {
    const url = new URL(getOutsideNeedsYouPath('!space:example.org'), 'https://chat.example.org');
    expect(decodeURIComponent(url.pathname)).toBe('/!space:example.org/threads');
    expect(getSpaceThreadsSearchParams(url.searchParams)).toEqual({ needsYouOutside: true });
  });

  it('does not change normal All threads links', () => {
    expect(getSpaceThreadsSearchParams(new URLSearchParams())).toEqual({
      needsYouOutside: false,
    });
  });
});
