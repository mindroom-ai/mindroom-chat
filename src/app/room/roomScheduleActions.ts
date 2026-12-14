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
import {
  isTrustedMindroomAgent,
  isTrustedMindroomResponder,
} from '../matrix/protocol/agentTrustStore';
import { discardFailedLocalEcho } from '../matrix/protocol/pendingLocalEcho';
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

const namesMatrixUser = (message: string, userId: string): boolean => {
  const id = userId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Reject embedded IDs and continuations of the server name or port, but allow punctuation.
  return new RegExp(
    `(?<![\\p{L}\\p{N}_@.=+%-])${id}(?![\\p{L}\\p{N}_@-]|\\.[\\p{L}\\p{N}]|:\\d)`,
    'u'
  ).test(message);
};

export function resolveScheduleEditRecipient(
  room: Room,
  myUserId: string,
  task: ParsedScheduledTask
): RoomMember | undefined {
  const event = room.currentState
    ?.getStateEvents?.(MINDROOM_SCHEDULED_TASK_EVENT)
    ?.find((candidate) => candidate.getStateKey() === task.taskId && !candidate.isRedacted?.());
  const sender = event?.getSender();
  if (event && isTrustedMindroomAgent(sender, myUserId, room)) {
    const { owner } = event.getContent<{ owner?: unknown }>();
    const ownerId = (typeof owner === 'string' && owner.trim()) || sender;
    if (ownerId && isTrustedMindroomResponder(ownerId, myUserId, room)) {
      const member = room.getMember?.(ownerId);
      if (member?.membership === 'join') return member;
    }
  }

  const responders = (room.getMembers?.() ?? []).filter(
    (member) =>
      member.membership === 'join' && isTrustedMindroomResponder(member.userId, myUserId, room)
  );
  if (responders.length === 1) return responders[0];
  const mentioned = responders.filter((member) =>
    namesMatrixUser(task.message ?? '', member.userId)
  );
  return mentioned.length === 1 ? mentioned[0] : undefined;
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
