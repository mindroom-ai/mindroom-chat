import { useId } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useStore } from 'jotai';
import { Icon, Icons, Text } from 'folds';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { phoneDrawerOpenAtom } from '../../members/useMembersDrawer';
import {
  phoneNavDrawerClosedState,
  phoneNavDrawerOpenAtom,
  phoneSheetOpenAtom,
} from '../../navigation/phoneNavDrawer';
import { navigateToRoomThread } from '../../navigation/threadNavigation';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { currentHistoryLocation } from '../../routes/historyStack';
import {
  getHomePath,
  getSpaceThreadsPath,
  getThreadsPath,
  withSearchParam,
} from '../../routes/pathUtils';
import { Surface, IconButton } from '../../ui/glass/GlassPrimitives';
import {
  drawerNoticeSlotAtom,
  pageNoticeSlotAtom,
  sheetNoticeSlotAtom,
} from '../../ui/noticeSlots';
import { PageSlot } from '../../ui/noticeSlots.css';
import {
  clearQueuedModelSendError,
  detachedDictationErrorAtom,
  queuedModelSendErrorsAtom,
  type DetachedDictationError,
} from '../roomInputDrafts';
import * as css from './DictationSendErrorNotice.css';

const HEADLINE_KEYS = {
  failed: 'composer.dictation.noticeFailed',
  noSpeech: 'composer.dictation.noticeNoSpeech',
  modelChangeNotConfirmed: 'composer.modelChangeNotConfirmed',
  modelChangeDraftEdited: 'composer.modelChangeDraftEdited',
} as const;

function ErrorCard({ failure, dismiss }: { failure: DetachedDictationError; dismiss: () => void }) {
  const headlineId = useId();
  const destinationId = useId();
  const { t } = useTranslation();
  const store = useStore();
  const client = useMatrixClient();
  const { navigateRoomThread, navigatePath, navigateRoom, roomPath } = useRoomNavigate();
  const { target, roomName } = failure;
  const headline = t(HEADLINE_KEYS[failure.kind]);
  let name: string | undefined;
  switch (target.kind) {
    case 'home':
      name = t('nav.home');
      break;
    case 'allThreads':
      name = t('home.recent.allThreads');
      break;
    case 'spaceThreads':
      name = target.spaceName ?? roomName;
      break;
    case 'room':
      name = roomName;
      break;
    case 'thread':
    case 'fork':
      name = target.threadTitle;
      break;
  }
  const destination =
    name === undefined
      ? t('composer.dictation.noticeOpenThread', { room: roomName })
      : t('composer.dictation.noticeOpen', { target: name });
  const openTarget = () => {
    store.set(phoneNavDrawerOpenAtom, false);
    store.set(phoneSheetOpenAtom, false);
    store.set(phoneDrawerOpenAtom, {});
    dismiss();

    switch (target.kind) {
      case 'thread':
        navigateRoomThread(target.roomId, target.threadId);
        break;
      case 'fork': {
        const { roomId, forkFrom } = target;
        const forkRoom = forkFrom.roomId ?? roomId;
        const forkAt = forkFrom.eventId;
        const isCrossRoom = forkRoom !== roomId;
        navigateToRoomThread({
          roomId,
          threadId: forkFrom.threadId,
          eventId: isCrossRoom ? undefined : forkAt,
          navigateRoomThreadDirect: (destRoomId, threadId, eventId, opts) =>
            navigatePath(
              isCrossRoom
                ? withSearchParam(roomPath(destRoomId), { forkRoom, forkThread: threadId, forkAt })
                : withSearchParam(roomPath(destRoomId, eventId), { threadId, forkAt }),
              opts
            ),
          location: currentHistoryLocation(),
        });
        break;
      }
      case 'room':
        navigateRoom(target.roomId);
        break;
      case 'allThreads':
        navigatePath(getThreadsPath(), { state: phoneNavDrawerClosedState });
        break;
      case 'spaceThreads':
        navigatePath(getSpaceThreadsPath(getCanonicalAliasOrRoomId(client, target.spaceId)), {
          state: phoneNavDrawerClosedState,
        });
        break;
      case 'home':
        navigatePath(getHomePath(), { state: phoneNavDrawerClosedState });
        break;
    }
  };

  return (
    <Surface variant="Critical" role="alert" data-cover-notice="" className={css.Card}>
      {/* eslint-disable-next-line mindroom/no-raw-button -- The wrapping jump target groups the headline and destination beside a separate dismiss button. */}
      <button
        type="button"
        className={css.JumpButton}
        onClick={openTarget}
        aria-labelledby={`${headlineId} ${destinationId}`}
      >
        <Icon size="200" src={Icons.Warning} className={css.Control} aria-hidden="true" />
        <span className={css.Copy}>
          <Text as="span" size="T300" id={headlineId}>
            {headline}
          </Text>
          <Text as="span" size="T200" id={destinationId} className={css.Destination}>
            {destination}
          </Text>
        </span>
        <Icon
          size="100"
          src={Icons.ChevronRight}
          className={css.Control}
          data-directional
          aria-hidden="true"
        />
      </button>
      <IconButton
        type="button"
        size="300"
        radii="300"
        variant="Critical"
        fill="None"
        className={css.Control}
        aria-label={t('mindroomUi.notices.dismiss')}
        onClick={dismiss}
      >
        <Icon size="100" src={Icons.Cross} aria-hidden="true" />
      </IconButton>
    </Surface>
  );
}

/** Non-blocking notice when a detached dictation or queued model send cannot be sent. */
export function DictationSendErrorNotice() {
  const store = useStore();
  const dictationFailure = useAtomValue(detachedDictationErrorAtom);
  const modelFailures = useAtomValue(queuedModelSendErrorsAtom);
  const failure = dictationFailure ?? modelFailures.values().next().value;
  const sheetSlot = useAtomValue(sheetNoticeSlotAtom);
  const drawerSlot = useAtomValue(drawerNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  if (!failure) return null;
  // Unlike the live capture controls, the retry notice stays behind modal dialogs.
  const slot = sheetSlot ?? drawerSlot ?? pageSlot;
  const dismiss = () => {
    if (dictationFailure) {
      store.set(detachedDictationErrorAtom, (current) =>
        current === failure ? undefined : current
      );
    } else {
      clearQueuedModelSendError(store, failure.ownerKey, failure);
    }
  };
  const card = <ErrorCard key={failure.ownerKey} failure={failure} dismiss={dismiss} />;
  return slot ? createPortal(card, slot) : <div className={PageSlot({ phone: false })}>{card}</div>;
}
