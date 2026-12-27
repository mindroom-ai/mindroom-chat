import { useLayoutEffect, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { NavigationType, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Box, Text } from 'folds';
import { hasEmbeddedConnectionsWork } from '../connections/embeddedConnectionsWork';
import { useClientConfig } from '../config/useClientConfig';
import { canvasesEnabled } from '../config/canvases';
import { useRailButtons } from '../settings/railButtons';
import { useSettingsContext } from '../settings/useSettingsContext';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../matrix/hooks/useServerSyncApplied';
import { useServerConfigs } from '../matrix/ServerConfigsLoader';
import { registerNativeDestinationOpener } from '../native/nativeUniversalLinks';
import { skipActiveLiveSlide } from '../navigation/phonePageSlide';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { usePluginClientConfig, isPluginEnabled } from '../plugins/pluginConfig';
import { registeredPlugins } from '../plugins/registry';
import { getPluginPageDestination, pluginRoutePath } from '../plugins/pluginPages';
import { resolveKnownRoomId } from '../navigation/useResolvedRoomIdOrAlias';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { isJoinedRoom } from '../navigation/routeVisibility';
import type { UnsavedAnswers } from '../navigation/unsavedMessageAnswers';
import {
  DestinationNavigatorContext,
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  roomDestinationVisit,
} from '../navigation/destinationContext';
import { OpenDestinationLinkContext } from '../rich-text/messageDestinationLinks';
import { getOriginBaseUrl } from '../routes/pathUtils';
import { isDesktopApp } from '../lib/nativeShell';
import { destinationReasonKey } from '../destinations/destinationRegistry';
import { coverNoticeSlotAtom, dialogNoticeSlotsAtom, pageNoticeSlotAtom } from '../ui/noticeSlots';
import { noticeCard } from '../ui/noticeSlots.css';
import { Surface } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { useDestinationDispatch, type DestinationDispatchEnvironment } from './destinationDispatch';

function DestinationUnavailableNotice() {
  const { t } = useTranslation();
  const [code, setCode] = useAtom(destinationNoticeAtom);
  const cover = useAtomValue(coverNoticeSlotAtom);
  const page = useAtomValue(pageNoticeSlotAtom);
  const slot = cover ?? page;
  if (!code || !slot) return null;
  return createPortal(
    <Surface variant="Critical" data-destination-notice="" style={noticeCard}>
      <Box direction="Column" gap="200" role="status">
        <Text size="B300">{t('featureUi.destinations.noticeTitle')}</Text>
        <Text size="T300">{t(destinationReasonKey(code))}</Text>
        <KitButton onClick={() => setCode(undefined)}>{t('threadActions.cancel')}</KitButton>
      </Box>
    </Surface>,
    slot
  );
}

export function DestinationNavigatorProvider({
  children,
  unsavedAnswers,
}: {
  children: ReactNode;
  unsavedAnswers: UnsavedAnswers;
}) {
  const store = useStore();
  const mx = useMatrixClient();
  const navigate = useNavigate();
  const { roomPath } = useRoomNavigate();
  const location = useLocation();
  const action = useNavigationType();
  const serverSyncApplied = useServerSyncApplied(mx);
  const { capabilitiesPending } = useServerConfigs();
  useLayoutEffect(() => {
    // Back or any other navigation can abandon the handoff before the room mounts.
    const pending = store.get(pendingRoomDestinationAtom);
    if (
      pending &&
      'destination' in pending &&
      (action === NavigationType.Pop || pending.visitId !== roomDestinationVisit(location.state))
    )
      store.set(pendingRoomDestinationAtom, undefined);
  }, [action, location, store]);
  const sessionId = useActiveSession()?.sessionId;
  const settings = useSettingsContext();
  const { help } = useRailButtons();
  const config = useClientConfig();
  const pluginConfig = usePluginClientConfig();
  const baseUrl = getOriginBaseUrl(config.hashRouter);
  const environment = useMemo<DestinationDispatchEnvironment>(
    () => ({
      platform: settings.nativeIOS
        ? 'ios'
        : settings.nativeAndroid
          ? 'android'
          : isDesktopApp()
            ? 'desktop'
            : 'web',
      settings,
      helpShown: help,
      canvasesShown: canvasesEnabled(config),
      getRoom: (roomId) => {
        const room = mx.getRoom(roomId);
        return room ? { joined: isJoinedRoom(room), space: room.isSpaceRoom() } : undefined;
      },
      resolveRoomId: (address) => resolveKnownRoomId(mx, address),
      pluginPage: (target) => {
        if (!target.plugin) return undefined;
        const { id, target: subpath } = target.plugin;
        const plugin = registeredPlugins.find((candidate) => candidate.id === id);
        return plugin &&
          isPluginEnabled(pluginConfig, id) &&
          plugin.pages?.some((page) => getPluginPageDestination(id, page) === target.id)
          ? pluginRoutePath(id, subpath)
          : undefined;
      },
      roomPath,
      navigate,
      location,
      action,
      sessionId,
      baseUrl,
      waitingForSync: !serverSyncApplied,
      capabilitiesPending,
      meetingCapturePending: settings.meetingCapturePending,
    }),
    [
      action,
      baseUrl,
      capabilitiesPending,
      config,
      help,
      location,
      mx,
      navigate,
      pluginConfig,
      roomPath,
      serverSyncApplied,
      sessionId,
      settings,
    ]
  );
  const navigator = useDestinationDispatch(environment, unsavedAnswers);
  const { openHref } = navigator;
  useLayoutEffect(
    () =>
      registerNativeDestinationOpener((appPath) => {
        // An external link can arrive while a dialog or embedded editor owns the page.
        if (
          store.get(dialogNoticeSlotsAtom).length > 0 ||
          hasEmbeddedConnectionsWork(location.pathname)
        ) {
          store.set(destinationNoticeAtom, 'unfinishedWork');
          return;
        }
        skipActiveLiveSlide();
        openHref(appPath);
      }),
    [location.pathname, openHref, store]
  );

  return (
    <DestinationNavigatorContext value={navigator}>
      <OpenDestinationLinkContext value={{ open: navigator.openHref, addressing: { baseUrl } }}>
        {children}
        <DestinationUnavailableNotice />
      </OpenDestinationLinkContext>
    </DestinationNavigatorContext>
  );
}
