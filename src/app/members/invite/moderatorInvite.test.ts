import { createClient, EventType, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { evaluateModeratorGrant, grantRoomModeratorRights } from './moderatorInvite';

it('does not grant moderator eligibility to a departed agent still on the anchored roster', () => {
  const viewer = '@me:example.org';
  const router = '@mindroom_router:example.org';
  const agent = '@coder:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room('!room:example.org', mx, viewer);
  const state = { room_id: room.roomId, sender: router, state_key: '' };
  const levels = { users: { [viewer]: 100, [router]: 100 } };
  room.currentState.setStateEvents([
    new MatrixEvent({ ...state, type: EventType.RoomCreate, content: { room_version: '11' } }),
    new MatrixEvent({ ...state, type: EventType.RoomPowerLevels, content: levels }),
    new MatrixEvent({ ...state, type: MINDROOM_ROUTER_STATE_EVENT, content: { user_id: router } }),
    new MatrixEvent({
      ...state,
      state_key: router,
      type: MINDROOM_ACCOUNTS_STATE_EVENT,
      content: { accounts: [agent] },
    }),
  ]);
  const setMembership = (membership: KnownMembership) =>
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...state,
        type: EventType.RoomMember,
        state_key: agent,
        sender: agent,
        content: { membership },
      }),
    ]);
  const decide = () => evaluateModeratorGrant(room, agent, viewer, levels, new Set());
  setMembership(KnownMembership.Join);
  expect(decide()).toEqual({ kind: 'grant', level: 50 });
  setMembership(KnownMembership.Leave);
  expect(decide()).toEqual({ kind: 'forbidden' });
});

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
