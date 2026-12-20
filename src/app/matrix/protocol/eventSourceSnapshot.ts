import { isRecord } from '../../lib/isRecord';
import { sanitizeJsonValue } from '../../lib/jsonSnapshot';
import { EVENT_NONCE_KEY } from './eventNonce';

const redactNonce = (snapshot: unknown): void => {
  if (Array.isArray(snapshot)) {
    snapshot.forEach(redactNonce);
  } else if (isRecord(snapshot)) {
    delete snapshot[EVENT_NONCE_KEY];
    Object.values(snapshot).forEach(redactNonce);
  }
};

/** Snapshot an event for display or export, not for the SDK's revision proof input. */
export const snapshotEventSource = (value: unknown): unknown => {
  const snapshot = sanitizeJsonValue(value);
  redactNonce(snapshot);
  return snapshot;
};
