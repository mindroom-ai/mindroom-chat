import { useEffect, useEffectEvent, useReducer, useState } from 'react';
import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { getAccountData, getStateEvent } from '../../matrix/room';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { readFreshPersonalPack } from '../custom/readFreshPersonalPack';
import type { PackAddress, PackContent } from '../custom/types';

const EMPTY_PACK: PackContent = {};
type Submission = { before?: MatrixEvent; content: PackContent; eventId?: string };

/** Keeps the accepted payload authoritative in the editor until sync is confirmed. */
export function usePackSubmission(client: MatrixClient, address: PackAddress | undefined) {
  const [submitted, setSubmitted] = useState<Submission>();
  const [unconfirmed, setUnconfirmed] = useState<{ event: MatrixEvent; write: Submission }>();
  const [attempt, nextAttempt] = useReducer((count: number) => count + 1, 0);
  const submittedRef = useLatestRef(submitted);
  const roomId = address?.roomId;
  const stateKey = address?.stateKey ?? '';

  // Subscriptions render the view; Apply and upload completion read the SDK directly.
  const readLatest = () => {
    const room = roomId && client.getRoom(roomId);
    const event = roomId
      ? room
        ? getStateEvent(room, StateEvent.PoniesRoomEmotes, stateKey)
        : undefined
      : getAccountData(client, AccountDataEvent.PoniesUserEmotes);
    const saved = event?.getContent<PackContent>() ?? EMPTY_PACK;
    const write = submittedRef.current;
    const matched =
      write &&
      (roomId
        ? !!write.eventId && write.eventId === event?.getId()
        : arePlainValuesEqual(write.content, saved));
    const waiting = matched ? undefined : write;
    return { event, saved, waiting, content: waiting?.content ?? saved };
  };
  const snapshot = readLatest();
  if (submitted && !snapshot.waiting) setSubmitted(undefined);

  // A different sync event can be older than the PUT or can replace its echo.
  const candidate =
    snapshot.waiting && snapshot.event !== snapshot.waiting.before ? snapshot.event : undefined;
  const readCurrent = useEffectEvent(readLatest);
  useEffect(() => {
    if (!candidate || !submitted) return undefined;
    let discarded = false;
    const confirm = async () => {
      let fresh: PackContent | undefined;
      try {
        fresh = roomId
          ? await client.getStateEvent(roomId, StateEvent.PoniesRoomEmotes, stateKey)
          : await readFreshPersonalPack(client);
      } catch {
        // Leave the accepted pack visible and allow a manual retry.
      }
      if (discarded) return;
      const latest = readCurrent();
      if (latest.waiting !== submitted || latest.event !== candidate) return;
      if (arePlainValuesEqual(fresh, latest.saved)) setSubmitted(undefined);
      else setUnconfirmed({ event: candidate, write: submitted });
    };
    void confirm();
    return () => {
      discarded = true;
    };
  }, [attempt, candidate, client, roomId, stateKey, submitted]);

  const retry =
    unconfirmed && candidate === unconfirmed.event && submitted === unconfirmed.write
      ? () => {
          setUnconfirmed(undefined);
          nextAttempt();
        }
      : undefined;
  return { snapshot, readLatest, setSubmitted, retry };
}
