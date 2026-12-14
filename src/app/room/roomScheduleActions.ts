import type { createStore } from 'jotai';
import { MsgType, type MatrixClient, type Room, type RoomMember } from 'matrix-js-sdk';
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
import { isRoomOwnerUserId } from '../matrix/protocol/roomAgentTrust';
import {
  MINDROOM_SCHEDULED_TASK_EVENT,
  type ParsedScheduledTask,
} from '../matrix/protocol/scheduledTaskContract';
import { getMessageRelation } from '../matrix/send/composeMessageRelation';
import {
  buildScheduleEditPrefix,
  isCommandSafeTaskId,
  isEditableTaskId,
} from '../schedules/roomSchedules';

function firstMentionedResponder(
  message: string,
  responders: RoomMember[]
): RoomMember | undefined {
  const handles = new Map<string, RoomMember | undefined>();
  let first: RoomMember | undefined;
  let offset = Infinity;
  const consider = (mention: string, member: RoomMember, short: boolean) => {
    const token = mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // A colon extends a short handle into a Matrix ID; for a full ID it may introduce a port.
    const end = short ? ':' : ':\\d';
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
    const aliases = [localpart];
    if (localpart.startsWith(AGENT_USERNAME_PREFIX)) {
      aliases.push(localpart.slice(AGENT_USERNAME_PREFIX.length));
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
  const event = room.currentState
    ?.getStateEvents?.(MINDROOM_SCHEDULED_TASK_EVENT)
    ?.find((candidate) => candidate.getStateKey() === task.taskId && !candidate.isRedacted?.());
  const sender = event?.getSender();
  let isLegacyRouterOwned = false;
  if (event && isTrustedMindroomAgent(sender, myUserId, room)) {
    const { owner } = event.getContent<{ owner?: unknown }>();
    const ownerId = (typeof owner === 'string' && owner.trim()) || sender;
    isLegacyRouterOwned = Boolean(ownerId && isRoomOwnerUserId(room, ownerId));
    if (ownerId && isTrustedMindroomResponder(ownerId, myUserId, room)) {
      const member = room.getMember?.(ownerId);
      if (member?.membership === 'join') return member;
    }
  }

  const responders = (room.getMembers?.() ?? [])
    .filter(
      (member) =>
        member.membership === 'join' && isTrustedMindroomResponder(member.userId, myUserId, room)
    )
    .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  if (responders.length < 2) return responders[0];
  const mentioned = task.message ? firstMentionedResponder(task.message, responders) : undefined;
  // The backend leaves the router in state when it restores the task under its heir.
  return mentioned ?? (isLegacyRouterOwned ? responders[0] : undefined);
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
