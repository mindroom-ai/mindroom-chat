import { type ReactNode, useEffect, useRef } from 'react';
import { Box } from 'folds';
import { useLocation } from 'react-router-dom';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { PanelRow } from '../members/PanelRow';
import { KeptOverviewLinksContext, SecondThreadContext } from '../navigation/secondThread';
import { threadOverviewIdentity } from '../navigation/threadNavigation';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { secondThreadWidthStorageKey } from '../preferences/accountStorageKeys';
import { settingsAtom } from '../preferences/settings';
import { useSetting } from '../preferences/useSetting';
import { joinPathComponent } from '../routes/pathUtils';
import { useShortcut } from '../shortcuts/useShortcut';
import type { AllThreadsScope } from '../threads/all/roomCatalog';
import { hasOpenOverlay } from '../lib/openOverlay';
import { usePanelSlot } from '../ui/panels/panelPresence';
import { SecondThreadDropZone } from './SecondThreadDropZone';
import { SecondThreadPanel } from './SecondThreadPanel';
import { SecondThreadRecovery } from './SecondThreadRecovery';
import { useSecondThreadFits } from './threadLayout';
import { saveThreadReadingPlace } from './threadHandoff';
import { useOverviewEscapeReadReceipts } from './useRoomEscapeReadReceipts';
import { useSecondThread, useSecondThreadControl } from './useSecondThread';

function OverviewContent({ scope, children }: { scope: AllThreadsScope; children: ReactNode }) {
  const mx = useMatrixClient();
  const location = useLocation();
  const { navigateRoomThread } = useRoomNavigate();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const paused = usePanePaused();
  const active = !paused && !!threadOverviewIdentity(mx, joinPathComponent(location));
  const enabled = active && !phone;
  const second = useSecondThread({
    mx,
    scope: scope.kind === 'space' ? { kind: 'space', spaceId: scope.space.roomId } : scope,
    locationKey: location.key,
    enabled,
    retainDrafts: active,
  });
  const { thread, room, close } = second;
  const fits = useSecondThreadFits();
  const widthKey = secondThreadWidthStorageKey(mx.getSafeUserId());
  const listRef = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  useOverviewEscapeReadReceipts(enabled && fits && !!thread, hideActivity);

  const control = useSecondThreadControl(second);
  useShortcut('openThreadBeside', () => {
    if (!control || hasOpenOverlay()) return false;
    const card = listRef.current?.ownerDocument.activeElement;
    if (
      !(card instanceof HTMLElement) ||
      !listRef.current?.contains(card) ||
      !card.matches('[data-space-threads-list] [data-thread-root-id]') ||
      card.closest('[inert]')
    )
      return false;
    const rootId = card.dataset.threadRootId;
    const roomId = card.closest<HTMLElement>('[data-scroll-anchor][data-room-id]')?.dataset.roomId;
    if (!rootId || !roomId || !control.offers(roomId, rootId)) return false;
    control.open(roomId, rootId);
    return true;
  });

  const expand = () => {
    if (thread && second.allows(thread)) {
      saveThreadReadingPlace(mx, thread);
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
        onGone={(focused) => {
          hadFocus.current = focused;
        }}
      />
    ) : undefined,
    false,
    () => enabled && fits
  );
  useEffect(() => {
    if (thread && fits) return;
    const focusBack = hadFocus.current;
    hadFocus.current = false;
    const list = listRef.current;
    if (focusBack && list && list.ownerDocument.activeElement === list.ownerDocument.body) {
      list.focus({ preventScroll: true });
    }
  }, [fits, thread]);

  return (
    <SecondThreadContext value={control}>
      <Box ref={listRef} grow="Yes" style={{ minWidth: 0, minHeight: 0 }} tabIndex={-1}>
        {children}
      </Box>
      <KeptOverviewLinksContext value={enabled}>{panel}</KeptOverviewLinksContext>
      {thread && room && !fits && (
        <SecondThreadRecovery
          room={room}
          threadId={thread.rootId}
          onOpen={expand}
          onClose={(hadFocus) => {
            if (hadFocus) listRef.current?.focus({ preventScroll: true });
            close();
          }}
        />
      )}
      {control && fits && <SecondThreadDropZone widthKey={widthKey} onOpen={control.open} />}
    </SecondThreadContext>
  );
}

/** The desktop second column stays inside either overview, not around the navigation. */
export function SecondThreadOverviewHost(props: { scope: AllThreadsScope; children: ReactNode }) {
  return (
    <PanelRow>
      <OverviewContent {...props} />
    </PanelRow>
  );
}
