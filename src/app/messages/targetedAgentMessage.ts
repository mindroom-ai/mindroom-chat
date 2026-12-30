import { EventType, MsgType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { getMxIdLocalPart } from '../matrix/matrix';
import { discardFailedLocalEcho } from '../matrix/protocol/pendingLocalEcho';
import { getMemberRawDisplayName } from '../matrix/room';
import { getMessageRelation } from '../matrix/send/composeMessageRelation';
import { sanitizeText } from '../rich-text/sanitize';

export const canSendRoomMessage = (room: Room, viewerId: string) =>
  room.getMyMembership() === 'join' &&
  room.currentState.maySendEvent(EventType.RoomMessage, viewerId);

export const buildTargetedAgentMessage = (
  room: Room,
  agentUserId: string,
  prompt: string,
  {
    threadId,
    replyEventId,
    appendix,
  }: {
    threadId?: string;
    replyEventId?: string;
    appendix?: { text: string; html: string };
  } = {}
) => {
  const agentName =
    getMemberRawDisplayName(room, agentUserId) ?? getMxIdLocalPart(agentUserId) ?? agentUserId;
  const mention = `<a href="https://matrix.to/#/${encodeURIComponent(agentUserId)}">${sanitizeText(agentName)}</a>`;
  const relation = getMessageRelation(replyEventId, undefined, threadId);
  return {
    msgtype: MsgType.Text as const,
    body: `${agentUserId} ${prompt}${appendix?.text ?? ''}`,
    format: 'org.matrix.custom.html' as const,
    formatted_body: `${mention} ${sanitizeText(prompt)}${appendix?.html ?? ''}`,
    'm.mentions': { user_ids: [agentUserId] },
    ...(relation ? { 'm.relates_to': relation } : {}),
  };
};

export async function sendMatrixMessageOrDiscardEcho(
  mx: MatrixClient,
  room: Room,
  content: Parameters<MatrixClient['sendMessage']>[2]
): Promise<void> {
  const txnId = mx.makeTxnId();
  try {
    // The thread overload can rewrite an already constructed relation.
    await mx.sendMessage(room.roomId, content, txnId);
  } catch (error) {
    discardFailedLocalEcho(mx, room.getEventForTxnId(txnId));
    throw error;
  }
}
