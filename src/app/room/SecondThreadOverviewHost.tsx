import { type ReactNode, useCallback, useEffect, useRef } from 'react';
import { Box } from 'folds';
import { useStore } from 'jotai';
import { useLocation } from 'react-router-dom';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { PanelRow } from '../members/PanelRow';
import { KeptOverviewLinksContext, SecondThreadContext } from '../navigation/secondThread';
import {
  threadOverviewIdentity,
  type ThreadOverviewIdentity,
} from '../navigation/threadNavigation';
import {
  UnsavedPanelContext,
  useAllowKeptThreadReplacement,
} from '../navigation/unsavedMessageAnswers';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { secondThreadWidthStorageKey } from '../preferences/accountStorageKeys';
import { settingsAtom } from '../preferences/settings';
import { useSetting } from '../preferences/useSetting';
import { joinPathComponent } from '../routes/pathUtils';
import { usePanelSlot } from '../ui/panels/panelPresence';
import { SecondThreadDropZone } from './SecondThreadDropZone';
import { canReturnSecondThreadFocus, SecondThreadPanel } from './SecondThreadPanel';
import { SecondThreadRecovery } from './SecondThreadRecovery';
import { useSecondThreadFits } from './threadLayout';
import { saveThreadReadingPlace } from './threadHandoff';
import { useOverviewEscapeReadReceipts } from './useRoomEscapeReadReceipts';
import {
  useOpenThreadBesideShortcut,
  useSecondThread,
  useSecondThreadControl,
} from './useSecondThread';

function OverviewContent({
  scope,
  children,
}: {
  scope: ThreadOverviewIdentity;
  children: ReactNode;
}) {
  const mx = useMatrixClient();
  const store = useStore();
  const allowKeptThreadReplacement = useAllowKeptThreadReplacement();
  const location = useLocation();
  const { navigateRoomThread } = useRoomNavigate();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const paused = usePanePaused();
  const active = !paused && !!threadOverviewIdentity(mx, joinPathComponent(location));
  const enabled = active && !phone;
  const second = useSecondThread({
    mx,
    scope,
    locationKey: location.key,
    enabled,
    retainDrafts: active,
  });
  const { thread, room, close } = second;
  const fits = useSecondThreadFits();
  const widthKey = secondThreadWidthStorageKey(mx.getSafeUserId());
  const listRef = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  const noteSecondGone = (focused: boolean) => {
    hadFocus.current = focused;
  };
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  useOverviewEscapeReadReceipts(enabled && fits && !!thread, hideActivity);

  const requestSecond = useCallback(
    (_id: string, show: () => void) => {
      if (allowKeptThreadReplacement()) show();
    },
    [allowKeptThreadReplacement]
  );
  const control = useSecondThreadControl(second, undefined, requestSecond);
  useOpenThreadBesideShortcut(control, () => {
    const card = listRef.current?.ownerDocument.activeElement;
    return card instanceof HTMLElement &&
      listRef.current?.contains(card) &&
      card.matches('[data-space-threads-list] [data-thread-root-id]')
      ? card
      : undefined;
  });

  const expand = () => {
    if (thread && second.allows(thread)) {
      saveThreadReadingPlace(mx, store, thread);
      navigateRoomThread(thread.roomId, thread.rootId, undefined, { returnToOrigin: true });
    }
  };
  const panel = usePanelSlot(
    thread && room && fits ? (
      <SecondThreadPanel
        key="thread"
        room={room}
        threadId={thread.rootId}
        showRoomName
        widthKey={widthKey}
        autoFocus={second.focus}
        verified={second.verified}
        onClose={close}
        onExpand={expand}
        onGone={noteSecondGone}
      />
    ) : undefined,
    false,
    () => enabled && fits
  );
  useEffect(() => {
    const focusBack = hadFocus.current;
    hadFocus.current = false;
    const list = listRef.current;
    if (enabled && !(thread && fits) && focusBack && list && canReturnSecondThreadFocus(list)) {
      list.focus({ preventScroll: true });
    }
  }, [enabled, fits, thread]);

  return (
    <SecondThreadContext value={control}>
      <Box ref={listRef} grow="Yes" style={{ minWidth: 0, minHeight: 0 }} tabIndex={-1}>
        {children}
      </Box>
      <KeptOverviewLinksContext value={enabled}>
        <UnsavedPanelContext value="thread">{panel}</UnsavedPanelContext>
      </KeptOverviewLinksContext>
      {thread && room && !fits && (
        <SecondThreadRecovery
          room={room}
          threadId={thread.rootId}
          onOpen={expand}
          onClose={close}
          onGone={noteSecondGone}
        />
      )}
      {control && fits && <SecondThreadDropZone widthKey={widthKey} onOpen={control.open} />}
    </SecondThreadContext>
  );
}

/** The desktop second column stays inside either overview, not around the navigation. */
export function SecondThreadOverviewHost(props: {
  scope: ThreadOverviewIdentity;
  children: ReactNode;
}) {
  return (
    <PanelRow>
      <OverviewContent {...props} />
    </PanelRow>
  );
}
