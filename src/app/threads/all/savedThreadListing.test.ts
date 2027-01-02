import { expect, it } from 'vitest';
import { getWireBundle } from '../../matrix/client/threadListGaps';
import { createThreadDiscoveryReader } from './allThreadsCheckpointModel';
import { savedThreadMatchesListing } from './savedThreadListing';
import { reply, root, setup } from './test-utils/checkpointFixtures';

it('matches detached listing evidence, but not missing text, waiting or unread rows', () => {
  const room = setup();
  const event = root();
  const answer = reply('$answer', 200, 'Use compost');
  event.setUnsigned({
    'm.relations': { 'm.thread': { count: 1, latest_event: answer.event } },
  });
  const discover = createThreadDiscoveryReader(room);
  const listed = discover(event, null, getWireBundle(event.event));
  expect(listed).toMatchObject({
    indexed: true,
    confirmedCount: { eventId: '$answer', ts: 200 },
    presentation: { preview: 'Use compost' },
  });
  const prior = { ...listed!, unread: false };
  expect(savedThreadMatchesListing(prior, listed)).toBe(true);
  expect(savedThreadMatchesListing(prior, undefined)).toBe(false);
  for (const change of [
    { presentation: { ...prior.presentation!, preview: undefined } },
    { waitingIds: ['$approval'] },
    { presentation: { ...prior.presentation!, people: [] } },
    { unread: true },
    { unreadReply: { eventId: '$answer', ts: 200 } },
  ])
    expect(savedThreadMatchesListing({ ...prior, ...change }, listed)).toBe(false);
  expect(room.getThreads()).toEqual([]);
});
