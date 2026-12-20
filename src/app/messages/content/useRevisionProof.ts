import { useEffect, useMemo, useState } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { EVENT_NONCE_KEY } from '../../matrix/protocol/eventNonce';
import type { MessageDecorationProps } from '../../plugins/messageDecoration';

export type EncryptedRevision = {
  original: MatrixEvent;
  winner: MatrixEvent;
  threadId?: string;
};

const readNonce = (event: MatrixEvent): string | undefined => {
  if (
    !event.isEncrypted?.() ||
    event.status ||
    event.isRedacted() ||
    event.isBeingDecrypted?.() ||
    event.isDecryptionFailure?.()
  )
    return undefined;
  const nonce: unknown = event.getClearContent?.()?.[EVENT_NONCE_KEY];
  return typeof nonce === 'string' && nonce.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(nonce)
    ? nonce
    : undefined;
};

const proofInput = (
  { roomId, eventId, effectiveEventId, sender }: MessageDecorationProps['event'],
  { original, winner }: EncryptedRevision,
  userId: string | null
): string | undefined => {
  if (
    !userId ||
    !isConfirmedMatrixEventId(eventId) ||
    !isConfirmedMatrixEventId(effectiveEventId) ||
    original.getId() !== eventId ||
    winner.getId() !== effectiveEventId ||
    original.getRoomId() !== roomId ||
    (winner.getRoomId() !== undefined && winner.getRoomId() !== roomId) ||
    winner.getSender() !== sender ||
    original.getSender() !== sender
  )
    return undefined;
  const first = readNonce(original);
  const last = original === winner ? first : readNonce(winner);
  if (!first || !last) return undefined;
  return [
    'mindroom.e2ee.revision.v1',
    roomId,
    eventId,
    effectiveEventId,
    sender,
    userId,
    first,
    last,
  ].join('\0');
};

/** Only mounted for a visible encrypted answer with enabled decoration slots. */
export function useRevisionProof(
  event: MessageDecorationProps['event'],
  revision: EncryptedRevision,
  scope?: string
) {
  const client = useMatrixClient();
  const subtle = globalThis.crypto?.subtle;
  const input = subtle && proofInput(event, revision, client.getUserId());
  // Do not reuse a settled digest across scope or account changes, even for the same event IDs.
  const request = useMemo(() => {
    void client;
    void scope;
    void revision.threadId;
    return subtle && input ? { subtle, input, token: Symbol() } : undefined;
  }, [client, scope, revision.threadId, subtle, input]);
  const [result, setResult] = useState<{ token: symbol; proof: string }>();
  useEffect(() => {
    if (!request) return;
    let current = true;
    const digest = async () => {
      try {
        const hash = await request.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(request.input)
        );
        const proof = btoa(String.fromCharCode(...new Uint8Array(hash)))
          .replaceAll('+', '-')
          .replaceAll('/', '_')
          .replace(/=+$/, '');
        if (current) setResult({ token: request.token, proof });
      } catch {
        // A missing or failed WebCrypto operation makes the revision unprovable.
      }
    };
    void digest();
    return () => {
      current = false;
    };
  }, [request]);
  return result && result.token === request?.token ? result.proof : undefined;
}
