import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import type { RoomMessageEventContent } from 'matrix-js-sdk/lib/@types/events';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isClientClosed } from '../../matrix/client/closeClient';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { readEncryptedFile } from '../../matrix/protocol/encryptedFile';
import { getCachedLongTextContent, getLongTextSource } from '../../matrix/protocol/longText';
import { discardFailedLocalEcho } from '../../matrix/protocol/pendingLocalEcho';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import {
  buildForwardContent,
  enforceForwardSize,
  ForwardError,
  getForwardSource,
  getForwardSourceRef,
  isEncryptedForwardSource,
} from './forwardContent';
import { forwardMedia } from './forwardMedia';
import { hasActiveRoomAgentForForward, isForwardTarget } from './forwardTargets';

const inFlight = new WeakMap<MatrixClient, Set<string>>();
const mediaIdentity = (content: Record<string, unknown>) =>
  JSON.stringify([content.url, readEncryptedFile(content.file)]);

/** Send one new event. Never reuse the source relation, encrypted file key or transaction ID. */
export async function sendForward(
  mx: MatrixClient,
  {
    sourceEvent,
    sourceIsThreadRoot,
    targetRoomId,
    targetThreadRootId,
    note,
    linkSchemes,
    allowAgentTrigger,
    includeSourceLink,
    uploadLimit,
    getActiveClient,
    signal,
    onDispatch,
  }: {
    sourceEvent: MatrixEvent;
    sourceIsThreadRoot?: boolean;
    targetRoomId: string;
    targetThreadRootId?: string;
    note?: string;
    linkSchemes?: readonly string[];
    allowAgentTrigger?: boolean;
    includeSourceLink?: boolean;
    uploadLimit?: number;
    getActiveClient: () => MatrixClient | undefined;
    signal?: AbortSignal;
    onDispatch?: () => void;
  }
): Promise<string> {
  const eventId = sourceEvent.getId();
  const sourceRoomId = sourceEvent.getRoomId();
  if (!eventId || !sourceRoomId) throw new ForwardError('invalidSource');
  const validate = () => {
    signal?.throwIfAborted();
    const userId = mx.getUserId();
    if (!userId || !mx.isLoggedIn() || isClientClosed(mx) || getActiveClient() !== mx) {
      throw new ForwardError('inactive');
    }
    const room = mx.getRoom(sourceRoomId);
    const event = room?.findEventById(eventId) ?? sourceEvent;
    if (!room || !isJoinedRoom(room) || sourceEvent.isRedacted())
      throw new ForwardError('invalidSource');
    const source = getForwardSource(room, event);
    if (!source || event.getId() !== eventId) throw new ForwardError('invalidSource');
    const sourceRef = includeSourceLink
      ? getForwardSourceRef(room, event, sourceIsThreadRoot)
      : undefined;
    const sourceEncrypted = isEncryptedForwardSource(room, event, source);
    if (sourceEncrypted && source.kind === 'text') throw new ForwardError('encryptedText');
    const target = mx.getRoom(targetRoomId);
    if (!isForwardTarget(target, userId)) throw new ForwardError('invalidTarget');
    if (allowAgentTrigger !== true && hasActiveRoomAgentForForward(target))
      throw new ForwardError('agentConfirmationRequired');
    if (targetThreadRootId) {
      if (!isConfirmedMatrixEventId(targetThreadRootId)) throw new ForwardError('invalidTarget');
      const thread = target.getThread(targetThreadRootId);
      if (!thread || thread.rootEvent?.isRedacted()) throw new ForwardError('invalidTarget');
    }
    const targetEncrypted = target.hasEncryptionStateEvent();
    if (sourceEncrypted && !targetEncrypted) throw new ForwardError('encrypted_to_plaintext');
    const longText =
      source.kind === 'text' && source.longText ? getLongTextSource(source.content) : undefined;
    const hydrated = longText ? getCachedLongTextContent(longText, mx) : undefined;
    const toolRows =
      source.kind === 'text' && isTrustedMindroomAgent(event.getSender(), userId, room);
    return { source, sourceRef, target, sourceEncrypted, targetEncrypted, hydrated, toolRows };
  };
  const pending = inFlight.get(mx) ?? new Set<string>();
  if (pending.has(eventId)) throw new ForwardError('busy');
  pending.add(eventId);
  inFlight.set(mx, pending);
  try {
    let current = validate();
    // An agent who hasn't spoken recently may be missing from a lazy-loaded member list.
    if (!current.target.membersLoaded()) {
      const { target } = current;
      await target.loadMembersIfNeeded();
      current = validate();
      if (current.target !== target) throw new ForwardError('invalidTarget');
    }
    const txnId = mx.makeTxnId();
    const options = { note, targetThreadRootId, linkSchemes };
    let content = buildForwardContent(current.source, { ...current, ...options });
    if (current.source.kind === 'media') {
      const identity = mediaIdentity(current.source.content);
      const targetEncrypted = current.targetEncrypted;
      const revalidate = () => {
        const next = validate();
        if (
          next.source.kind !== 'media' ||
          mediaIdentity(next.source.content) !== identity ||
          next.targetEncrypted !== targetEncrypted
        ) {
          throw new ForwardError('invalidMedia');
        }
        return next;
      };
      const media = await forwardMedia(mx, current.source.content, {
        ...current,
        uploadLimit,
        signal,
        beforeUpload: revalidate,
      });
      current = revalidate();
      content = buildForwardContent(current.source, { ...current, ...options });
      if ('file' in media) content.file = media.file;
      else {
        content.url = media.url;
        if (media.thumbnailInfo) content.info = { ...content.info, ...media.thumbnailInfo };
      }
    }
    enforceForwardSize(content);
    signal?.throwIfAborted();
    onDispatch?.();
    try {
      const result = await mx.sendMessage(
        targetRoomId,
        targetThreadRootId ?? null,
        content as RoomMessageEventContent,
        txnId
      );
      return result.event_id;
    } catch (error) {
      discardFailedLocalEcho(mx, current.target.getEventForTxnId(txnId));
      throw error;
    }
  } finally {
    pending.delete(eventId);
  }
}
