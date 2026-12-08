import { resolveComputerApiUrl } from '../../computer/api';
import type { DictationJournalMeta } from '../capture/captureJournal';
import { NATIVE_IOS_DICTATION_ORIGIN } from './nativeIOSDictationTranscriber';

/** The recording's immutable destination, independent of the currently usable request room. */
export type DictationTarget = Readonly<{ key: string; roomId?: string }>;

export const readDictationJournalTarget = (
  meta: DictationJournalMeta
): DictationTarget | undefined => {
  const key =
    meta.originTargetKey ??
    (meta.originApiUrl === NATIVE_IOS_DICTATION_ORIGIN
      ? NATIVE_IOS_DICTATION_ORIGIN
      : resolveComputerApiUrl(meta.originApiUrl));
  return key === undefined ? undefined : { key, roomId: meta.originRoomId };
};

export const dictationJournalTargetFields = (target: DictationTarget | undefined) => {
  if (!target) return {};
  const originApiUrl = target.key.startsWith('matrix-peer:') ? undefined : target.key;
  return {
    originTargetKey: target.key,
    ...(originApiUrl === undefined ? {} : { originApiUrl }),
    ...(target.roomId === undefined ? {} : { originRoomId: target.roomId }),
  };
};

export const matchesDictationTarget = (
  original: DictationTarget | undefined,
  current: DictationTarget
) =>
  original?.key === current.key &&
  (!current.key.startsWith('matrix-peer:') || original.roomId === current.roomId);
