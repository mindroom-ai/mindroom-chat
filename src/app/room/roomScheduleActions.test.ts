import { MatrixEvent, RoomMember, type Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createParagraphElement } from '../editor/utils';
import { setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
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
    currentState: {
      getStateEvents: (type: string) => (type === MINDROOM_SCHEDULED_TASK_EVENT ? events : []),
    },
    getMembers: () => members,
    getMember: (id: string) => members.find(({ userId }) => userId === id),
  }) as unknown as Room;
const scheduleEvent = (owner?: string, sender = router, stateKey = task.taskId) =>
  new MatrixEvent({
    type: MINDROOM_SCHEDULED_TASK_EVENT,
    state_key: stateKey,
    sender,
    content: { owner },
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
