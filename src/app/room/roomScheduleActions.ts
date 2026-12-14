import type { createStore } from 'jotai';
import { EventType, MsgType, type MatrixClient, type Room, type RoomMember } from 'matrix-js-sdk';
import type { RoomMessageEventContent } from 'matrix-js-sdk/lib/types';
import { Element, Text, type Descendant } from 'slate';
import { liveCaptureAtom } from '../composer/capture/liveCapture';
import { confirmedVoiceThreadId } from '../composer/RoomInputExtensions';
import {
  composerOfferAtom,
  getRoomInputDraftKey,
  pendingVoiceSendDraftAtom,
  roomIdToMsgDraftAtomFamily,
} from '../composer/roomInputDrafts';
import { memberName } from '../editor/autocomplete/mentionRanking';
import { BlockType } from '../editor/types';
import { createMentionElement, createParagraphElement } from '../editor/utils';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { getMxIdLocalPart } from '../lib/matrixIds';
import { AGENT_USERNAME_PREFIX } from '../matrix/protocol/agentIdentity';
import {
  isTrustedMindroomAgent,
  isTrustedMindroomResponder,
} from '../matrix/protocol/agentTrustStore';
import { discardFailedLocalEcho } from '../matrix/protocol/pendingLocalEcho';
import { parsePowerLevels, readPowerLevel } from '../matrix/protocol/powerLevels';
import { isRoomOwnerUserId, roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import { readRoomCreators } from '../matrix/protocol/roomCreators';
import {
  isPendingScheduledTaskStatus,
  parseScheduledTaskStateEvent,
  SCHEDULED_TASK_EVENT_TYPES,
  type ParsedScheduledTask,
} from '../matrix/protocol/scheduledTaskContract';
import { getMessageRelation } from '../matrix/send/composeMessageRelation';
import { StateEvent } from '../matrix/types/room';
import {
  buildScheduleEditPrefix,
  isCommandSafeTaskId,
  isEditableTaskId,
} from '../schedules/roomSchedules';

function maySendRoomMessage(room: Room, userId: string): boolean {
  const eventType = room.hasEncryptionStateEvent?.()
    ? EventType.RoomMessageEncrypted
    : EventType.RoomMessage;
  const state = room.currentState;
  if (state?.maySendEvent) return state.maySendEvent(eventType, userId);

  const stateEvent = (type: StateEvent) =>
    state?.getStateEvents?.(type)?.find((event) => event.getStateKey() === '');
  const power = stateEvent(StateEvent.RoomPowerLevels);
  if (!power) return true;
  const create = stateEvent(StateEvent.RoomCreate);
  if (create && readRoomCreators(create.getWireContent(), create.getSender()).has(userId)) {
    return true;
  }
  const levels = parsePowerLevels(power.getWireContent());
  return readPowerLevel.user(levels, userId) >= readPowerLevel.event(levels, eventType);
}

function scheduleAgentNamespace(
  room: Room,
  members: RoomMember[],
  responders: RoomMember[],
  legacyRouterId: string | undefined
): string | undefined {
  const ownerIds = [
    legacyRouterId,
    roomBoundRoster(room)?.ownerUserId,
    ...members.filter(({ membership }) => membership === 'join').map(({ userId }) => userId),
  ];
  for (const ownerId of ownerIds) {
    const router = getMxIdLocalPart(ownerId)?.match(/^mindroom_router(?:_([a-z0-9]{4,32}))?$/i);
    // A bare router rules out a namespace, even if agent names share a suffix.
    if (
      router &&
      isTrustedMindroomAgent(ownerId, room.myUserId, room) &&
      isRoomOwnerUserId(room, ownerId)
    )
      return router[1]?.toLowerCase();
  }

  const suffixes = responders.flatMap(({ userId }) => {
    const localpart = getMxIdLocalPart(userId)?.toLowerCase();
    return localpart?.startsWith(AGENT_USERNAME_PREFIX)
      ? [localpart.slice(AGENT_USERNAME_PREFIX.length).match(/^.+_([a-z0-9]{4,32})$/)?.[1]]
      : [];
  });
  const [namespace] = suffixes;
  return suffixes.every((suffix) => suffix === namespace) ? namespace : undefined;
}

function firstMentionedResponder(
  message: string,
  responders: RoomMember[],
  namespace?: string
): RoomMember | undefined {
  const handles = new Map<string, RoomMember | undefined>();
  const suffix = namespace ? `_${namespace}` : undefined;
  let first: RoomMember | undefined;
  let offset = Infinity;
  const consider = (mention: string, member: RoomMember, short: boolean) => {
    const token = mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Reject server suffixes and ports, not a sentence colon followed by whitespace.
    const end = short ? ':[a-zA-Z0-9\\[]' : ':\\d';
    const index = message.search(
      new RegExp(
        `(?<![\\p{L}\\p{M}\\p{N}_@.=+%-])${token}(?![\\p{L}\\p{M}\\p{N}_@-]|\\.[\\p{L}\\p{M}\\p{N}]|${end})`,
        short ? 'iu' : 'u'
      )
    );
    if (index >= 0 && index < offset) {
      first = member;
      offset = index;
    }
  };
  for (const member of responders) {
    consider(member.userId, member, false);
    const localpart = getMxIdLocalPart(member.userId)?.toLowerCase();
    if (!localpart) continue;
    const aliases = new Set([localpart]);
    if (localpart.startsWith(AGENT_USERNAME_PREFIX)) {
      const name = localpart.slice(AGENT_USERNAME_PREFIX.length);
      aliases.add(name);
      if (suffix && name.length > suffix.length && name.endsWith(suffix)) {
        const stem = name.slice(0, -suffix.length);
        aliases.add(stem);
        aliases.add(`${AGENT_USERNAME_PREFIX}${stem}`);
      }
    }
    for (const alias of aliases) {
      if (alias) handles.set(alias, handles.has(alias) ? undefined : member);
    }
  }
  for (const [handle, member] of handles) {
    if (member) consider(`@${handle}`, member, true);
  }
  return first;
}

export function resolveScheduleEditRecipient(
  room: Room,
  myUserId: string,
  task: ParsedScheduledTask
): RoomMember | undefined {
  const event = SCHEDULED_TASK_EVENT_TYPES.flatMap(
    (type) => room.currentState?.getStateEvents?.(type) ?? []
  ).find((candidate) => {
    if (candidate.isRedacted?.()) return false;
    const parsed = parseScheduledTaskStateEvent(candidate);
    return parsed?.taskId === task.taskId && isPendingScheduledTaskStatus(parsed.status);
  });
  const sender = event?.getSender();
  let legacyRouterId: string | undefined;
  if (event && isTrustedMindroomAgent(sender, myUserId, room)) {
    const { owner } = event.getContent<{ owner?: unknown }>();
    const ownerId = (typeof owner === 'string' && owner.trim()) || sender;
    if (ownerId && isRoomOwnerUserId(room, ownerId)) legacyRouterId = ownerId;
    if (ownerId && isTrustedMindroomResponder(ownerId, myUserId, room)) {
      const member = room.getMember?.(ownerId);
      if (member?.membership === 'join' && maySendRoomMessage(room, ownerId)) return member;
    }
  }

  const members = room.getMembers?.() ?? [];
  const responders = members
    .filter(
      (member) =>
        member.membership === 'join' &&
        isTrustedMindroomResponder(member.userId, myUserId, room) &&
        maySendRoomMessage(room, member.userId)
    )
    .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  if (responders.length < 2) return responders[0];
  const mentioned = task.message
    ? firstMentionedResponder(
        task.message,
        responders,
        scheduleAgentNamespace(room, members, responders, legacyRouterId)
      )
    : undefined;
  // The backend leaves the router in state when it restores the task under its heir.
  return mentioned ?? (legacyRouterId ? responders[0] : undefined);
}

export function buildScheduleEditOffer(taskId: string, recipient?: RoomMember): Descendant[] {
  const prefix = buildScheduleEditPrefix(taskId);
  if (!recipient) return [createParagraphElement(prefix)];
  return [
    {
      type: BlockType.Paragraph,
      children: [
        { text: '' },
        createMentionElement(recipient.userId, `@${memberName(recipient)}`, false),
        { text: ` ${prefix}` },
      ],
    },
  ];
}

export function matchesScheduleEditDraft(
  draft: readonly Descendant[],
  taskId: string,
  recipient?: RoomMember
): boolean {
  const [paragraph] = draft;
  if (!Element.isElement(paragraph) || paragraph.type !== BlockType.Paragraph) return false;
  const [first, mention, suffix] = paragraph.children;
  const prefix = buildScheduleEditPrefix(taskId);
  if (!recipient) return Text.isText(first) && first.text.startsWith(prefix);
  return (
    Text.isText(first) &&
    first.text === '' &&
    Element.isElement(mention) &&
    mention.type === BlockType.Mention &&
    mention.id === recipient.userId &&
    Text.isText(suffix) &&
    suffix.text.startsWith(` ${prefix}`)
  );
}

/** Prepares an edit for the active composer. Apply it after the dialog releases focus. */
export function prepareScheduleEditDraft(
  store: ReturnType<typeof createStore>,
  room: Room,
  myUserId: string,
  threadId: string | undefined,
  task: ParsedScheduledTask
): (() => void) | 'draft-busy' | undefined {
  if (task.preApprovedCall || !isEditableTaskId(task.taskId)) return undefined;
  if (store.get(liveCaptureAtom) !== undefined || store.get(pendingVoiceSendDraftAtom)?.recovered) {
    return 'draft-busy';
  }
  const key: [string, string, string?] = [myUserId, room.roomId, threadId];
  const draftAtom = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(...key));
  const existing = store.get(draftAtom);
  const recipient = resolveScheduleEditRecipient(room, myUserId, task);
  const offer = matchesScheduleEditDraft(existing, task.taskId, recipient)
    ? existing
    : buildScheduleEditOffer(task.taskId, recipient);
  const status = store.get(composerOfferAtom(key, offer, confirmedVoiceThreadId));
  if (status === 'busy') return 'draft-busy';
  return () => {
    if (status === 'empty') store.set(draftAtom, offer);
  };
}

/**
 * Posts `!cancel_schedule <taskId>` to the task's confirmed destination (its thread or the room
 * timeline) and discards any failed local echo if sending fails.
 */
export async function sendCancelScheduledTask(
  mx: MatrixClient,
  room: Room,
  task: ParsedScheduledTask
): Promise<void> {
  if (!isCommandSafeTaskId(task.taskId)) {
    throw new Error('Unsupported task ID');
  }
  // Always post the cancel command to the task's own confirmed destination, never falling back
  // to the room timeline for a thread-bound task whose thread ID is unconfirmed.
  let cancelTargetThreadId: string | undefined;
  if (!task.newThread && task.threadId) {
    if (!isConfirmedMatrixEventId(task.threadId)) {
      throw new Error('Unconfirmed thread destination');
    }
    cancelTargetThreadId = task.threadId;
  }
  const relation = getMessageRelation(undefined, undefined, cancelTargetThreadId);
  const content = {
    msgtype: MsgType.Text,
    body: `!cancel_schedule ${task.taskId}`,
    ...(relation ? { 'm.relates_to': relation } : {}),
  } as RoomMessageEventContent;
  const txnId = mx.makeTxnId();
  try {
    await mx.sendMessage(room.roomId, cancelTargetThreadId ?? null, content, txnId);
  } catch (error) {
    discardFailedLocalEcho(mx, room.getEventForTxnId(txnId));
    throw error;
  }
}
