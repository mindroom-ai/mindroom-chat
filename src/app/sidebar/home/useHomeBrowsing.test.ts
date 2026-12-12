import { describe, expect, it } from 'vitest';
import { reconcileHomeBrowsing, type HomeBrowsingState } from './useHomeBrowsing';

const roomId = '!room:example.org';
const room = { routeKey: 'first', roomId, tab: 'rooms' as const };
const browsing: HomeBrowsingState = {
  tab: 'dms',
  filters: { dms: 'planning', agents: 'drafts' },
  destination: room,
};
const hidden = () => false;

describe('reconcileHomeBrowsing', () => {
  it('does not replay a recorded destination after switching tabs or remounting', () => {
    expect(reconcileHomeBrowsing(browsing, room, 'reveal', hidden).browsing).toBe(browsing);
  });

  it('leaves the active tab and filters alone during an in-room transition', () => {
    const destination = { ...room, routeKey: 'message' };
    expect(reconcileHomeBrowsing(browsing, destination, 'default', hidden)).toEqual({
      browsing: { ...browsing, destination },
    });
  });

  it.each([
    ['first', 'reveal', 'rooms'],
    ['message', 'default', 'agents'],
  ] as const)('preserves browsing when the open DM moves on %s', (routeKey, intent, tab) => {
    const saved: HomeBrowsingState = {
      ...browsing,
      tab: 'agents',
      destination: { ...room, tab: 'dms' },
    };
    const destination = { routeKey, roomId, tab };
    expect(reconcileHomeBrowsing(saved, destination, intent, hidden)).toEqual({
      browsing: routeKey === room.routeKey ? saved : { ...saved, destination },
    });
  });

  it('lets an explicit same-room jump select and reveal its tab', () => {
    const destination = { ...room, routeKey: 'palette' };
    expect(reconcileHomeBrowsing(browsing, destination, 'reveal', hidden)).toEqual({
      browsing: { ...browsing, destination, tab: 'rooms' },
      revealRoomId: roomId,
    });
  });

  it('changes tabs without revealing for a dock open, clearing only the filter that hides it', () => {
    const destination = { routeKey: 'dock', roomId: '!agent:example.org', tab: 'agents' as const };
    expect(reconcileHomeBrowsing(browsing, destination, 'preserve', hidden)).toEqual({
      browsing: { tab: 'agents', filters: { dms: 'planning', agents: '' }, destination },
      revealRoomId: undefined,
    });
  });
});
