import { useCallback, useMemo, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Box, Text } from 'folds';
import { useClientConfig } from '../config/useClientConfig';
import { canvasesEnabled } from '../config/canvases';
import { useRailButtons } from '../settings/railButtons';
import { useSettingsContext } from '../settings/useSettingsContext';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { usePluginClientConfig, isPluginEnabled } from '../plugins/pluginConfig';
import { registeredPlugins } from '../plugins/registry';
import { getPluginPageDestination, pluginRoutePath } from '../plugins/pluginPages';
import { resolveKnownRoomId } from '../navigation/useResolvedRoomIdOrAlias';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { createRoomModalAtom } from '../navigation/createRoomModal';
import { createSpaceModalAtom } from '../navigation/createSpaceModal';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { settingsModalAtom } from '../navigation/settingsModal';
import { roomSettingsAtom } from '../navigation/roomSettingsState';
import { RoomSettingsPage } from '../preferences/roomSettingDefinitions';
import { shortcutHelpOpenAtom } from '../navigation/shortcutHelpState';
import { helpMenuOpenAtom, tourAtom } from '../navigation/tourState';
import {
  commandPaletteOpenAtom,
  commandPaletteInitialQueryAtom,
} from '../command-palette/commandPaletteState';
import {
  DestinationNavigatorContext,
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  type DestinationNavigator,
  type RoomDestinationHost,
} from '../navigation/destinationContext';
import { OpenDestinationLinkContext } from '../rich-text/messageDestinationLinks';
import {
  getDirectRoomPath,
  getHomeRoomPath,
  getOriginBaseUrl,
  getSpaceSearchPath,
  joinPathComponent,
  withSearchParam,
} from '../routes/pathUtils';
import {
  DESTINATION_RETURN_STATE,
  OPENED_FROM_OUTSIDE_STATE,
  historyAt,
  isDestinationReturnActive,
} from '../routes/historyStack';
import { isSettingsPageRequest } from '../preferences/settingsRegistry';
import { HOME_PATH } from '../routes/paths';
import { isDesktopApp } from '../lib/nativeShell';
import {
  destinationReasonKey,
  evaluateDestinationAvailability,
  resolveDestination,
  type DestinationRequest,
  type DestinationError,
  type ResolvedDestination,
} from '../destinations/destinationRegistry';
import { TOUR_STEP_IDS, isRoomDestination } from '../destinations/destinationDefinitions';
import { parseDestinationHref } from '../destinations/destinationUrl';
import { coverNoticeSlotAtom, pageNoticeSlotAtom } from '../ui/noticeSlots';
import { noticeCard } from '../ui/noticeSlots.css';
import { Surface } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { mDirectAtom } from '../matrix/state/mDirectList';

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

export function DestinationNavigatorProvider({ children }: { children: ReactNode }) {
  const store = useStore();
  const mx = useMatrixClient();
  const navigate = useNavigate();
  const location = useLocation();
  const action = useNavigationType();
  const session = useActiveSession();
  const settings = useSettingsContext();
  const railButtons = useRailButtons();
  const config = useClientConfig();
  const pluginConfig = usePluginClientConfig();
  const roomHost = useRef<RoomDestinationHost>(undefined);
  const registerRoom = useCallback<DestinationNavigator['registerRoom']>((host) => {
    roomHost.current = host;
    return () => {
      if (roomHost.current === host) roomHost.current = undefined;
    };
  }, []);
  const baseUrl = getOriginBaseUrl(config.hashRouter);
  const navigator = useMemo<DestinationNavigator>(() => {
    const platform = settings.nativeIOS
      ? 'ios'
      : settings.nativeAndroid
        ? 'android'
        : isDesktopApp()
          ? 'desktop'
          : 'web';
    const roomTarget = (target: ResolvedDestination, request: DestinationRequest) => {
      const mounted = roomHost.current;
      const address = target.params.room ?? request.source?.roomId ?? mounted?.roomId;
      if (!address) return undefined;
      const roomId = resolveKnownRoomId(mx, address) ?? address;
      const threadId =
        target.params.thread ??
        (target.params.room === undefined || request.source?.roomId === roomId
          ? request.source
            ? request.source.threadId
            : mounted?.roomId === roomId
              ? mounted.threadId
              : undefined
          : undefined);
      return { roomId, threadId, mounted, room: mx.getRoom(roomId) };
    };
    const pluginPage = (target: ResolvedDestination) => {
      if (!target.plugin) return undefined;
      const { id, target: subpath } = target.plugin;
      const plugin = registeredPlugins.find((candidate) => candidate.id === id);
      return plugin &&
        isPluginEnabled(pluginConfig, id) &&
        plugin.pages?.some((page) => getPluginPageDestination(id, page) === target.id)
        ? pluginRoutePath(id, subpath)
        : undefined;
    };
    const availability = (
      target: ResolvedDestination,
      request: DestinationRequest
    ): DestinationError | undefined => {
      const standard = evaluateDestinationAvailability(target, {
        platform,
        request,
        settings,
        controlling:
          roomHost.current?.controlling &&
          !(
            target.id === 'room/panel/computer' &&
            request.initiator === 'agent' &&
            roomHost.current.controlledAgent === request.senderAgentUserId
          ),
      });
      if (standard) return standard;
      if (target.id === 'menu/help' && !railButtons.help) return 'unavailable';
      if (target.id === 'page/canvases' && !canvasesEnabled(config)) return 'unavailable';
      if (target.definition.kind === 'plugin_page' && !pluginPage(target))
        return 'pluginUnavailable';
      if (!isRoomDestination(target.id)) return undefined;
      const place = roomTarget(target, request);
      if (!place) return 'roomRequired';
      const { room, roomId, threadId, mounted } = place;
      if (roomId.startsWith('!') && !isJoinedRoom(room)) return 'roomUnavailable';
      if (room?.isSpaceRoom()) {
        return target.id === 'room/settings' ||
          (target.definition.kind === 'room_settings_page' &&
            !threadId &&
            target.id !== 'room/settings/mindroom')
          ? target.id === 'room/settings/developer-tools' && !settings.developerTools
            ? 'unavailable'
            : undefined
          : 'roomUnavailable';
      }
      if (mounted?.roomId === roomId && (threadId === undefined || threadId === mounted.threadId))
        return mounted.evaluate(target, request);
      return undefined;
    };
    const execute = (request?: DestinationRequest, ingress = false, legacySettings = false) => {
      const target = request && resolveDestination(request.destination, request.params);
      const denial = !target
        ? 'invalid'
        : !target.ok
          ? target.code
          : request
            ? legacySettings
              ? undefined
              : availability(target, request)
            : 'invalid';
      const stack = ingress ? historyAt(location, session?.sessionId, action) : undefined;
      const warm = !!stack && stack.index > 0;
      const replace = ingress || request?.replace;
      const state =
        ingress && !warm
          ? OPENED_FROM_OUTSIDE_STATE
          : ingress ||
              request?.initiator === 'agent' ||
              request?.returnToOrigin ||
              (replace && isDestinationReturnActive(location))
            ? DESTINATION_RETURN_STATE
            : undefined;
      const options = { replace, state };
      const leaveIngress = () => {
        if (!ingress) return;
        if (warm) void navigate(-1);
        else void navigate(HOME_PATH, options);
      };
      if (denial || !target?.ok || !request) {
        leaveIngress();
        store.set(destinationNoticeAtom, denial ?? 'invalid');
        return;
      }
      const path =
        target.id === 'page/search' && request.searchSpaceId
          ? withSearchParam(getSpaceSearchPath(request.searchSpaceId), {
              term: target.params.term,
              rooms: target.params.room,
            })
          : target.id === 'page/search' && request.searchEverywhere
            ? withSearchParam(target.path ?? HOME_PATH, {
                term: target.params.term,
                global: 'true',
              })
            : (target.path ?? pluginPage(target));
      store.set(destinationNoticeAtom, undefined);
      if (path) {
        if (path !== joinPathComponent(location)) void navigate(path, options);
        return;
      }
      const { id, params } = target;
      if (isRoomDestination(id)) {
        const place = roomTarget(target, request);
        if (!place) {
          leaveIngress();
          return;
        }
        const { roomId, threadId, mounted, room } = place;
        if (room?.isSpaceRoom()) {
          leaveIngress();
          const page = Object.values(RoomSettingsPage).find(
            (value) => id === `room/settings/${value}`
          );
          store.set(roomSettingsAtom, (open) => ({
            roomId,
            page,
            request: (open?.request ?? 0) + 1,
          }));
        } else if (
          !ingress &&
          mounted?.roomId === roomId &&
          (threadId === undefined || threadId === mounted.threadId)
        ) {
          mounted.open(target, request);
        } else {
          store.set(pendingRoomDestinationAtom, { roomId, threadId, destination: target, request });
          const pathForRoom = store.get(mDirectAtom).has(roomId)
            ? getDirectRoomPath
            : getHomeRoomPath;
          void navigate(
            withSearchParam(pathForRoom(encodeURIComponent(roomId)), { threadId }),
            options
          );
        }
        return;
      }
      leaveIngress();
      if (
        target.definition.kind === 'settings_root' ||
        target.definition.kind === 'settings_page'
      ) {
        store.set(settingsModalAtom, (previous) => ({
          initialPage: target.settingPage,
          initialSetting: params.setting,
          requestId: previous?.requestId === 'destination:1' ? 'destination:2' : 'destination:1',
        }));
        return;
      }
      const sourceSpace =
        request.initiator !== 'agent' && mx.getRoom(request.source?.roomId)?.isSpaceRoom()
          ? request.source?.roomId
          : undefined;
      switch (id) {
        case 'dialog/command-palette': {
          const tab =
            params.mode === 'rooms' || params.mode === 'actions' || params.mode === 'messages'
              ? params.mode
              : 'all';
          store.set(commandPaletteInitialQueryAtom, params.query ?? '');
          store.set(commandPaletteOpenAtom, tab);
          break;
        }
        case 'dialog/shortcuts':
          store.set(shortcutHelpOpenAtom, true);
          break;
        case 'dialog/tour':
          store.set(tourAtom, {
            level: params.level === 'quick' ? 'quick' : 'full',
            initialStep: TOUR_STEP_IDS.find((step) => step === params.step),
          });
          break;
        case 'dialog/create-room':
          store.set(createRoomModalAtom, { spaceId: sourceSpace });
          break;
        case 'dialog/create-space':
          store.set(createSpaceModalAtom, { spaceId: sourceSpace });
          break;
        case 'dialog/desktop-access':
          store.set(desktopAccessModalAtom, {
            roomId: request.initiator !== 'agent' ? request.source?.roomId : undefined,
          });
          break;
        case 'menu/help':
          store.set(helpMenuOpenAtom, true);
          break;
        default:
          store.set(destinationNoticeAtom, 'unknown');
      }
    };
    return {
      registerRoom,
      open: (request) => execute(request),
      openHref: (href, source, ingress) => {
        const parsed = parseDestinationHref(href, { baseUrl });
        if (ingress && /^\/settings(?:[/?]|$)/.test(href)) {
          const page = parsed?.destination.slice('settings/'.length);
          execute(
            {
              destination: isSettingsPageRequest(page) ? `settings/${page}` : 'settings',
              params: parsed?.params,
            },
            true,
            true
          );
          return;
        }
        execute(parsed && { ...parsed, source, returnToOrigin: true }, ingress);
      },
      evaluate: (request) => {
        const result = resolveDestination(request.destination, request.params);
        return result.ok ? availability(result, request) : result.code;
      },
    };
  }, [
    store,
    mx,
    navigate,
    location,
    action,
    session?.sessionId,
    settings,
    railButtons,
    config,
    pluginConfig,
    registerRoom,
    baseUrl,
  ]);

  return (
    <DestinationNavigatorContext value={navigator}>
      <OpenDestinationLinkContext value={{ open: navigator.openHref, addressing: { baseUrl } }}>
        {children}
        <DestinationUnavailableNotice />
      </OpenDestinationLinkContext>
    </DestinationNavigatorContext>
  );
}
