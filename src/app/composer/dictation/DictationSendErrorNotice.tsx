import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useStore } from 'jotai';
import { Icon, IconButton, Icons, Text } from 'folds';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { phoneDrawerOpenAtom } from '../../members/useMembersDrawer';
import { createRoomModalAtom } from '../../navigation/createRoomModal';
import { createSpaceModalAtom } from '../../navigation/createSpaceModal';
import { closeDesktopAccessModal } from '../../navigation/desktopAccessModal';
import { navigateAfterClosingImageViewer } from '../../navigation/imageViewerState';
import {
  phoneNavDrawerClosedState,
  phoneNavDrawerOpenAtom,
  phoneSheetOpenAtom,
} from '../../navigation/phoneNavDrawer';
import { roomSettingsAtom } from '../../navigation/roomSettingsState';
import { roomTriggersDialogAtom } from '../../navigation/roomTriggersDialog';
import { settingsModalAtom } from '../../navigation/settingsModal';
import { shortcutHelpOpenAtom } from '../../navigation/shortcutHelpState';
import { tourAtom } from '../../navigation/tourState';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { userRoomProfileAtom } from '../../navigation/userRoomProfile';
import {
  getHomePath,
  getSpaceThreadsPath,
  getThreadsPath,
  withSearchParam,
} from '../../routes/pathUtils';
import { Surface } from '../../ui/glass/GlassPrimitives';
import { coverNoticeSlotAtom, pageNoticeSlotAtom } from '../../ui/noticeSlots';
import { PageSlot } from '../../ui/noticeSlots.css';
import { detachedDictationErrorAtom, type DetachedDictationError } from '../roomInputDrafts';
import * as css from './DictationSendErrorNotice.css';

type NoticeProps = {
  /** Put away shell-owned covers. Return false to leave the notice in place for later. */
  prepareToNavigate?: () => boolean;
};

function ErrorCard({
  failure,
  prepareToNavigate,
}: NoticeProps & { failure: DetachedDictationError }) {
  const { t } = useTranslation();
  const store = useStore();
  const client = useMatrixClient();
  const { navigateRoomThread, navigatePath, navigateRoom, roomPath } = useRoomNavigate();
  const { target, roomName } = failure;
  const headline = t(
    failure.kind === 'noSpeech'
      ? 'composer.dictation.noticeNoSpeech'
      : 'composer.dictation.noticeFailed'
  );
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
  const dismiss = () => {
    store.set(detachedDictationErrorAtom, (current) => (current === failure ? undefined : current));
  };
  const jumpToTarget = () => {
    store.set(phoneNavDrawerOpenAtom, false);
    store.set(phoneSheetOpenAtom, false);
    store.set(phoneDrawerOpenAtom, {});
    store.set(settingsModalAtom, undefined);
    store.set(roomSettingsAtom, undefined);
    store.set(createRoomModalAtom, undefined);
    store.set(createSpaceModalAtom, undefined);
    store.set(userRoomProfileAtom, undefined);
    closeDesktopAccessModal(store);
    store.set(roomTriggersDialogAtom, undefined);
    store.set(shortcutHelpOpenAtom, false);
    store.set(tourAtom, undefined);
    dismiss();

    switch (target.kind) {
      case 'thread':
        navigateRoomThread(target.roomId, target.threadId);
        break;
      case 'fork': {
        const { roomId, forkFrom } = target;
        const { roomId: forkRoom, threadId, eventId: forkAt } = forkFrom;
        navigatePath(
          withSearchParam(
            roomPath(roomId),
            forkRoom && forkRoom !== roomId
              ? { forkRoom, forkThread: threadId, forkAt }
              : { threadId, forkAt }
          )
        );
        break;
      }
      case 'room':
        navigateRoom(target.roomId);
        break;
      case 'allThreads':
        navigatePath(getThreadsPath());
        break;
      case 'spaceThreads':
        navigatePath(getSpaceThreadsPath(getCanonicalAliasOrRoomId(client, target.spaceId)));
        break;
      case 'home':
        navigatePath(getHomePath(), { state: phoneNavDrawerClosedState });
        break;
    }
  };
  const openTarget = () => {
    if (prepareToNavigate?.() === false) return;
    navigateAfterClosingImageViewer(store, jumpToTarget);
  };

  return (
    <Surface variant="Critical" role="alert" data-cover-notice="" className={css.Card}>
      <button
        type="button"
        className={css.JumpButton}
        onClick={openTarget}
        aria-label={`${headline}. ${destination}`}
      >
        <Icon size="200" src={Icons.Warning} className={css.Control} aria-hidden="true" />
        <span className={css.Copy}>
          <Text as="span" size="T300">
            {headline}
          </Text>
          <Text as="span" size="T200" className={css.Destination}>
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

/** Non-blocking notice when a detached Finish & Send dictation fails or hears no speech elsewhere. */
export function DictationSendErrorNotice({ prepareToNavigate }: NoticeProps) {
  const failure = useAtomValue(detachedDictationErrorAtom);
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  if (!failure) return null;
  const slot = coverSlot ?? pageSlot;
  const card = <ErrorCard failure={failure} prepareToNavigate={prepareToNavigate} />;
  return slot ? createPortal(card, slot) : <div className={PageSlot({ phone: false })}>{card}</div>;
}
