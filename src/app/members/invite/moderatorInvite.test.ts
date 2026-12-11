import { createClient, EventType, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { grantRoomModeratorRights } from './moderatorInvite';

it('does not grant moderator rights if the agent was banned before the queued grant ran', async () => {
  const viewer = '@me:example.org';
  const agent = '@mindroom_coder:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room('!room:example.org', mx, viewer);
  vi.spyOn(room, 'getVersion').mockReturnValue('11');
  vi.spyOn(mx, 'getStateEvent').mockResolvedValue({ users: { [viewer]: 100 } });
  const send = vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$grant' });

  const grant = grantRoomModeratorRights(mx, room, agent, 50);
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: room.roomId,
      type: EventType.RoomMember,
      state_key: agent,
      sender: viewer,
      content: { membership: KnownMembership.Ban },
    }),
  ]);

  expect(await grant).toEqual({ kind: 'forbidden' });
  expect(send).not.toHaveBeenCalled();
});
