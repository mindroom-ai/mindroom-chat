import { EventType, MatrixEvent, RoomMember, RoomState, type Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createParagraphElement } from '../editor/utils';
import slot from '../matrix/protocol/__fixtures__/schedule-slot.json';
import { setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../matrix/protocol/routerBinding';
import {
  MINDROOM_SCHEDULED_TASK_EVENT,
  type ParsedScheduledTask,
} from '../matrix/protocol/scheduledTaskContract';
import {
  buildScheduleEditOffer,
  matchesScheduleEditDraft,
  resolveScheduleEditRecipient,
} from './roomScheduleActions';

const viewer = '@tester:s';
const a = '@mindroom_a:s';
const b = '@mindroom_b:s';
const router = '@mindroom_router:s';
const task: ParsedScheduledTask = {
  taskId: 'slot',
  status: 'pending',
  threadId: null,
  newThread: false,
  scheduleType: 'once',
  executeAt: null,
};

const member = (id: string, membership = 'join') =>
  Object.assign(new RoomMember('!room:s', id), { membership });
const agentA = member(a);
const agentB = member(b);
const roomWith = (members: RoomMember[], events: MatrixEvent[] = []) =>
  ({
    roomId: '!room:s',
    myUserId: viewer,
    currentState: {
      getStateEvents: (type: string) => events.filter((event) => event.getType() === type),
    },
    getMembers: () => members,
    getMember: (id: string) => members.find(({ userId }) => userId === id),
  }) as unknown as Room;

const roomWithSDKState = (members: RoomMember[], events: MatrixEvent[], encrypted: boolean) => {
  const room = roomWith(members);
  const currentState = new RoomState(room.roomId);
  currentState.setStateEvents([
    ...members.map(
      ({ userId, membership }) =>
        new MatrixEvent({
          room_id: room.roomId,
          type: EventType.RoomMember,
          state_key: userId,
          sender: userId,
          content: { membership },
        })
    ),
    ...events.map(({ event }) => new MatrixEvent({ ...event, room_id: room.roomId })),
  ]);
  return Object.assign(room, { currentState, hasEncryptionStateEvent: () => encrypted });
};

const scheduleEvent = (owner?: string, sender = router, stateKey = task.taskId) =>
  new MatrixEvent({
    type: MINDROOM_SCHEDULED_TASK_EVENT,
    state_key: stateKey,
    sender,
    content: { owner, status: 'pending' },
  });

describe('resolveScheduleEditRecipient', () => {
  afterEach(() => setKnownMindroomAgents(viewer, new Set()));

  it('uses the trusted owner of this task even when the prompt names another agent', () => {
    const room = roomWith(
      [agentA, agentB],
      [scheduleEvent(a, router, 'other'), scheduleEvent(` ${b} `)]
    );
    expect(resolveScheduleEditRecipient(room, viewer, { ...task, message: a })).toBe(agentB);
  });

  it.each([undefined, a])('uses a slot task owner even when the prompt is %j', (message) => {
    const event = new MatrixEvent({
      ...slot,
      sender: router,
      room_id: '!room:s',
      content: {
        ...slot.content,
        owner: b,
        workflow: JSON.stringify({
          schedule_type: 'once',
          execute_at: '2030-01-02T12:00:00Z',
          message: 'Check the example',
          description: 'Check the example',
          created_by: viewer,
          room_id: '!room:s',
        }),
      },
    });
    const room = roomWith([agentA, agentB], [event]);
    expect(
      resolveScheduleEditRecipient(room, viewer, { ...task, taskId: slot.content.task_id, message })
    ).toBe(agentB);
  });

  it('ignores a non-pending task owner', () => {
    const event = new MatrixEvent({
      ...scheduleEvent(b).event,
      content: { owner: b, status: 'completed' },
    });
    expect(
      resolveScheduleEditRecipient(roomWith([agentA, agentB], [event]), viewer, task)
    ).toBeUndefined();
  });

  it.each([false, true])('excludes muted responders (encrypted room: %s)', (encrypted) => {
    const agentC = member('@mindroom_c:s');
    const expectedType = encrypted ? EventType.RoomMessageEncrypted : EventType.RoomMessage;
    const create = new MatrixEvent({
      type: EventType.RoomCreate,
      state_key: '',
      sender: viewer,
      content: { room_version: '11' },
    });
    const roomFor = (owner: string, eligible: string[]) => {
      const levels = new MatrixEvent({
        type: EventType.RoomPowerLevels,
        state_key: '',
        content: {
          events: { [expectedType]: 50 },
          users: Object.fromEntries(eligible.map((id) => [id, 50])),
        },
      });
      return roomWithSDKState(
        [agentA, agentB, agentC],
        [scheduleEvent(owner), create, levels],
        encrypted
      );
    };
    const legacy = roomFor(router, [b, agentC.userId]);
    expect(resolveScheduleEditRecipient(legacy, viewer, task)).toBe(agentB);
    const mentioned = { ...task, message: '@a ask @c' };
    expect(resolveScheduleEditRecipient(legacy, viewer, mentioned)).toBe(agentC);
    expect(resolveScheduleEditRecipient(roomFor(a, [b, agentC.userId]), viewer, mentioned)).toBe(
      agentC
    );
    expect(resolveScheduleEditRecipient(roomFor(router, []), viewer, task)).toBeUndefined();
  });

  it('keeps privileged v12 creators eligible in an encrypted room', () => {
    const levels = new MatrixEvent({
      type: EventType.RoomPowerLevels,
      state_key: '',
      content: { events: { [EventType.RoomMessageEncrypted]: 50 } },
    });
    const create = new MatrixEvent({
      type: EventType.RoomCreate,
      state_key: '',
      sender: b,
      content: { room_version: '12' },
    });
    const room = roomWithSDKState([agentA, agentB], [scheduleEvent(router), create, levels], true);
    expect(resolveScheduleEditRecipient(room, viewer, task)).toBe(agentB);
  });

  it('uses a trusted sender when owner is absent or blank', () => {
    for (const owner of [undefined, ' ']) {
      const room = roomWith([agentA, agentB], [scheduleEvent(owner, a)]);
      expect(resolveScheduleEditRecipient(room, viewer, task)).toBe(agentA);
    }
  });

  it('ignores a forged owner and a redacted event', () => {
    const redacted = scheduleEvent(router);
    redacted.makeRedacted(new MatrixEvent({ type: 'm.room.redaction' }), roomWith([]));
    for (const event of [scheduleEvent(b, viewer), scheduleEvent(router, viewer), redacted]) {
      expect(
        resolveScheduleEditRecipient(roomWith([agentA, agentB], [event]), viewer, task)
      ).toBeUndefined();
    }
  });

  it.each([router, b, undefined])('falls back from %j to the only joined responder', (owner) => {
    const room = roomWith(
      [agentA, member(b, 'leave'), member(router), member(viewer)],
      owner ? [scheduleEvent(owner)] : []
    );
    expect(resolveScheduleEditRecipient(room, viewer, task)).toBe(agentA);
  });

  it.each([
    [`(${b}), then @a`, agentB],
    [`@b ask ${a}`, agentB],
    ['@b ask @a', agentB],
    ['@A ask @b', agentA],
    ['@MINDROOM_B', agentB],
  ])('uses the first joined responder mentioned in %j', (message, recipient) => {
    const room = roomWith([agentB, agentA], [scheduleEvent(router)]);
    expect(resolveScheduleEditRecipient(room, viewer, { ...task, message })).toBe(recipient);
  });

  it.each([true, false])(
    'resolves namespaced handles (trusted router present: %s)',
    (withRouter) => {
      const analyst = member('@mindroom_analyst_t12345678:s');
      const helper = member('@mindroom_helper_t12345678:s');
      const ownerId = '@mindroom_router_t12345678:s';
      const state = (type: string, key: string, content: Record<string, unknown>) =>
        new MatrixEvent({ type, state_key: key, sender: ownerId, content });
      const room = withRouter
        ? roomWith(
            // This account has a different suffix, so only the bound router can establish the namespace.
            [analyst, helper, member(ownerId), member('@mindroom_other_different:s')],
            [
              state('m.room.power_levels', '', { users: { [ownerId]: 100 } }),
              state(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: ownerId }),
              state(MINDROOM_ACCOUNTS_STATE_EVENT, ownerId, {
                accounts: [ownerId, analyst.userId, helper.userId],
                owner_user_id: ownerId,
              }),
              scheduleEvent(ownerId, ownerId),
            ]
          )
        : roomWith([analyst, helper]);
      for (const message of [
        '@helper remind me',
        '@helper: remind me',
        '@helper:\nremind me',
        '@mindroom_helper remind me',
      ]) {
        expect(resolveScheduleEditRecipient(room, viewer, { ...task, message }), message).toBe(
          helper
        );
      }
    }
  );

  it.each([
    ['@helper: remind me', true],
    ['@helper:\nremind me', true],
    ['@helper:other.server remind me', false],
    ['@helper:[::1] remind me', false],
  ])('distinguishes punctuation from a server suffix in %j', (message, mentionsHelper) => {
    const analyst = member('@mindroom_analyst:s');
    const helper = member('@mindroom_helper:s');
    const room = roomWith([analyst, helper, member(router)], [scheduleEvent(router)]);
    expect(resolveScheduleEditRecipient(room, viewer, { ...task, message })).toBe(
      mentionsHelper ? helper : analyst
    );
  });

  it('does not strip agent name suffixes in a room with a bare router', () => {
    const codeDocs = member('@mindroom_code_docs:s');
    const apiDocs = member('@mindroom_api_docs:s');
    const room = roomWith([codeDocs, apiDocs, member(router)]);
    for (const message of ['@code remind me', '@api remind me']) {
      expect(resolveScheduleEditRecipient(room, viewer, { ...task, message })).toBeUndefined();
    }
    expect(
      resolveScheduleEditRecipient(room, viewer, { ...task, message: '@code_docs remind me' })
    ).toBe(codeDocs);
  });

  it.each([
    'foo@b.com',
    '@b2',
    '@b:other.org',
    `${b}2`,
    `x${b}`,
    `${b}.extra`,
    `${b}:8448`,
    undefined,
  ])('falls back to the lowest Matrix ID for a router-owned task with %j', (message) => {
    const room = roomWith([agentB, agentA], [scheduleEvent(router)]);
    expect(resolveScheduleEditRecipient(room, viewer, { ...task, message })).toBe(agentA);
  });

  it('uses the lowest Matrix ID for older tasks last written by the router without an owner', () => {
    const room = roomWith([agentB, agentA], [scheduleEvent()]);
    expect(resolveScheduleEditRecipient(room, viewer, task)).toBe(agentA);
  });

  it('matches the handle of a custom-named agent trusted by discovery', () => {
    const custom = member('@custom_bot:s');
    setKnownMindroomAgents(viewer, new Set([custom.userId]));
    const room = roomWith([agentA, agentB, custom], [scheduleEvent(router)]);
    expect(
      resolveScheduleEditRecipient(room, viewer, { ...task, message: '@custom_bot hello' })
    ).toBe(custom);
  });

  it('skips ambiguous short handles but still accepts the exact Matrix ID', () => {
    const custom = member('@a:s');
    setKnownMindroomAgents(viewer, new Set([custom.userId]));
    const room = roomWith([agentA, agentB, custom], [scheduleEvent(router)]);
    expect(resolveScheduleEditRecipient(room, viewer, { ...task, message: '@a ask @b' })).toBe(
      agentB
    );
    expect(resolveScheduleEditRecipient(room, viewer, { ...task, message: `@a ask ${a}` })).toBe(
      agentA
    );
  });

  it('does not let a foreign bare router override a shared agent namespace', () => {
    const analyst = member('@mindroom_analyst_t12345678:s');
    const helper = member('@mindroom_helper_t12345678:s');
    const room = roomWith([analyst, helper, member('@mindroom_router:other.server')]);
    expect(
      resolveScheduleEditRecipient(room, viewer, { ...task, message: '@helper: remind me' })
    ).toBe(helper);
  });

  it('does not guess for a departed non-router owner but accepts a joined mention', () => {
    const departed = member('@mindroom_departed:s', 'leave');
    const room = roomWith([agentA, agentB, departed], [scheduleEvent(departed.userId)]);
    expect(resolveScheduleEditRecipient(room, viewer, task)).toBeUndefined();
    expect(
      resolveScheduleEditRecipient(room, viewer, { ...task, message: '@departed ask @b' })
    ).toBe(agentB);
  });

  it('returns no recipient without a joined trusted responder', () => {
    const room = roomWith(
      [member(a, 'leave'), member(router), member(viewer)],
      [scheduleEvent(router)]
    );
    expect(resolveScheduleEditRecipient(room, viewer, task)).toBeUndefined();
  });
});

describe('matchesScheduleEditDraft', () => {
  it.each([undefined, agentA])(
    'resumes untouched, extended and multiline drafts for %j',
    (recipient) => {
      const offer = buildScheduleEditOffer(task.taskId, recipient);
      expect(matchesScheduleEditDraft(offer, task.taskId, recipient)).toBe(true);
      const paragraph = offer[0]!;
      if (!('children' in paragraph)) throw new Error('Expected a paragraph');
      const end = paragraph.children.at(-1)!;
      if (!('text' in end)) throw new Error('Expected a text suffix');
      end.text += 'tomorrow';
      expect(matchesScheduleEditDraft(offer, task.taskId, recipient)).toBe(true);
      expect(
        matchesScheduleEditDraft(
          [...offer, createParagraphElement('Second line')],
          task.taskId,
          recipient
        )
      ).toBe(true);
      expect(matchesScheduleEditDraft(offer, 'different', recipient)).toBe(false);
    }
  );

  it('does not resume a different recipient, legacy command, or ID with a shared prefix', () => {
    expect(matchesScheduleEditDraft(buildScheduleEditOffer('slot', agentA), 'slot', agentB)).toBe(
      false
    );
    expect(matchesScheduleEditDraft(buildScheduleEditOffer('slot', agentA), 'slot')).toBe(false);
    expect(matchesScheduleEditDraft(buildScheduleEditOffer('slot'), 'slot', agentA)).toBe(false);
    expect(
      matchesScheduleEditDraft([createParagraphElement('!edit_schedule slot tomorrow')], 'slot')
    ).toBe(false);
    expect(matchesScheduleEditDraft(buildScheduleEditOffer('slot: daily'), 'slot')).toBe(false);
  });
});
