import { useCallback, useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import type { Location, NavigateFunction, NavigationType } from 'react-router-dom';
import { randomUuid } from '../lib/randomUuid';
import {
  isPaletteDestinationMode,
  isRoomDestination,
  TOUR_STEP_IDS,
  type DestinationPlatform,
} from '../destinations/destinationDefinitions';
import {
  evaluateDestinationAvailability,
  resolveDestination,
  type DestinationError,
  type DestinationRequest,
  type ResolvedDestination,
} from '../destinations/destinationRegistry';
import { parseDestinationHref } from '../destinations/destinationUrl';
import {
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  type DestinationNavigator,
  type RoomDestinationHost,
  type RoomDestinationSnapshot,
} from '../navigation/destinationContext';
import { hasTransientWork, type UnsavedAnswers } from '../navigation/unsavedMessageAnswers';
import { createRoomModalAtom } from '../navigation/createRoomModal';
import { createSpaceModalAtom } from '../navigation/createSpaceModal';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import {
  canOpenSpaceRoomSettings,
  openRoomSettingsDestination,
} from '../navigation/roomSettingsState';
import { openSettingsDestination } from '../navigation/settingsModal';
import { shortcutHelpOpenAtom } from '../navigation/shortcutHelpState';
import { helpMenuOpenAtom, tourAtom } from '../navigation/tourState';
import {
  commandPaletteInitialQueryAtom,
  commandPaletteOpenAtom,
} from '../command-palette/commandPaletteState';
import { isSettingsPageRequest, type SettingsContext } from '../preferences/settingsRegistry';
import {
  DESTINATION_RETURN_STATE,
  OPENED_FROM_OUTSIDE_STATE,
  ROOM_DESTINATION_STATE,
  historyAt,
  isDestinationPageState,
  isDestinationReturnActive,
  phoneNavDrawerClosedState,
} from '../routes/historyStack';
import { getSpaceSearchPath, joinPathComponent, withSearchParam } from '../routes/pathUtils';
import { HOME_PATH, HOME_SEARCH_PATH } from '../routes/paths';

type RoomAccess = { joined: boolean; space: boolean };
export type DestinationDispatchEnvironment = {
  platform: DestinationPlatform;
  settings: SettingsContext;
  helpShown: boolean;
  canvasesShown: boolean;
  getRoom: (roomId: string) => RoomAccess | undefined;
  resolveRoomId?: (address: string) => string | undefined;
  pluginPage?: (target: ResolvedDestination) => string | undefined;
  roomPath: (roomId: string) => string;
  navigate: NavigateFunction;
  location: Location;
  action?: NavigationType;
  sessionId?: string;
  baseUrl?: string;
  waitingForSync?: boolean;
  capabilitiesPending?: boolean;
  meetingCapturePending?: boolean;
  /** Isolated renderers can supply a room owner without mounting the routed room. */
  openUnhostedRoom?: (
    roomId: string,
    target: ResolvedDestination,
    request: DestinationRequest,
    threadId?: string
  ) => boolean;
};

type DispatchMode = 'open' | 'ingress' | 'legacy-settings';

/** The same destination dispatch for the signed-in shell and isolated controls. */
export function useDestinationDispatch(
  environment: DestinationDispatchEnvironment,
  unsavedAnswers: UnsavedAnswers
): DestinationNavigator {
  const store = useStore();
  const roomHost = useRef<RoomDestinationHost>(undefined);
  const registerRoom = useCallback<DestinationNavigator['registerRoom']>((host) => {
    roomHost.current = host;
    return () => {
      if (roomHost.current === host) roomHost.current = undefined;
    };
  }, []);

  return useMemo(() => {
    const { platform, settings, getRoom, navigate, location } = environment;
    const roomTarget = <Host extends RoomDestinationSnapshot>(
      target: ResolvedDestination,
      request: DestinationRequest,
      host: Host | undefined
    ) => {
      const address = target.params.room ?? request.source?.roomId ?? host?.roomId;
      if (!address) return undefined;
      const roomId = environment.resolveRoomId?.(address) ?? address;
      const sameRoom = host?.roomId === roomId ? host : undefined;
      const threadId =
        target.params.thread ??
        (target.params.room === undefined
          ? request.source && Object.hasOwn(request.source, 'threadId')
            ? request.source.threadId
            : sameRoom?.threadId
          : undefined);
      return {
        roomId,
        threadId,
        mounted: sameRoom?.threadId === threadId ? sameRoom : undefined,
        room: getRoom(roomId),
      };
    };
    const prepare = <Host extends RoomDestinationSnapshot>(
      request: DestinationRequest,
      mode: DispatchMode,
      host: Host | undefined
    ) => {
      const target = resolveDestination(request.destination, request.params);
      if (!target.ok) return target;
      if (mode === 'legacy-settings') return { ok: true, target } as const;
      const denial = evaluateDestinationAvailability(target, {
        platform,
        request,
        settings,
        controlling:
          host?.controlling &&
          !(
            target.id === 'room/panel/computer' &&
            request.initiator === 'agent' &&
            host.controlledAgent === request.senderAgentUserId
          ),
      });
      const denied = (code: DestinationError) => ({ ok: false, code }) as const;
      if (denial) return denied(denial);
      if (target.id === 'menu/help' && !environment.helpShown) return denied('unavailable');
      if (target.id === 'page/canvases' && !environment.canvasesShown) return denied('unavailable');
      if (target.definition.kind === 'plugin_page') {
        const path = environment.pluginPage?.(target);
        return path ? ({ ok: true, target, path } as const) : denied('pluginUnavailable');
      }
      if (!isRoomDestination(target.id)) return { ok: true, target } as const;
      const place = roomTarget(target, request, host);
      if (!place) return denied('roomRequired');
      const { room, roomId, threadId, mounted } = place;
      if (
        request.initiator === 'agent' &&
        (request.source?.roomId !== roomId || request.source.threadId !== threadId)
      )
        return denied('agentScope');
      if (roomId.startsWith('!') && !room?.joined) return denied('roomUnavailable');
      if (room?.space) {
        if (!canOpenSpaceRoomSettings(target, threadId)) return denied('roomUnavailable');
      } else {
        const roomDenial = mounted?.evaluate(target, request);
        if (roomDenial) return denied(roomDenial);
      }
      return { ok: true, target, place } as const;
    };
    const destinationPath = (target: ResolvedDestination, request: DestinationRequest) => {
      if (target.id === 'page/search' && request.initiator !== 'agent') {
        if (request.searchSpaceId)
          return withSearchParam(getSpaceSearchPath(request.searchSpaceId), {
            term: target.params.term,
            rooms: target.params.room,
          });
        if (request.searchEverywhere !== undefined)
          return withSearchParam(HOME_SEARCH_PATH, {
            term: request.searchEverywhere || undefined,
            global: 'true',
          });
      }
      if (
        target.id === 'page/direct-create' &&
        request.initiator !== 'agent' &&
        request.directRecipient
      )
        return withSearchParam(target.path ?? HOME_PATH, { userId: request.directRecipient });
      return target.path;
    };
    const execute = (request?: DestinationRequest, mode: DispatchMode = 'open') => {
      const ingress = mode !== 'open';
      const presentation = ingress || request?.initiator === 'agent' || request?.returnToOrigin;
      const replace = ingress || request?.replace;
      const stack = replace
        ? historyAt(location, environment.sessionId, environment.action)
        : undefined;
      const warm = ingress && !!stack && stack.index > 0;
      const state =
        ingress && !warm
          ? OPENED_FROM_OUTSIDE_STATE
          : presentation || (stack && isDestinationReturnActive(stack))
            ? DESTINATION_RETURN_STATE
            : undefined;
      const options = { replace, state };
      const leaveIngress = () => {
        if (!ingress) return;
        if (warm) void navigate(-1);
        else void navigate(HOME_PATH, options);
      };
      const blockDeparture = () => {
        if (!presentation || !hasTransientWork(store.get(unsavedAnswers))) return false;
        leaveIngress();
        store.set(destinationNoticeAtom, 'unfinishedWork');
        return true;
      };
      const prepared = request && prepare(request, mode, roomHost.current);
      if (!prepared?.ok || !request) {
        leaveIngress();
        store.set(destinationNoticeAtom, prepared && !prepared.ok ? prepared.code : 'invalid');
        return;
      }
      const { target } = prepared;
      const path = 'path' in prepared ? prepared.path : destinationPath(target, request);
      store.set(destinationNoticeAtom, undefined);
      if (path) {
        // Local pushes can reopen the current page's navigation. A shared list visit needs a
        // separate entry only when the current page is not already marked as a visit.
        const section =
          target.id === 'page/home' || target.id === 'page/direct' || target.id === 'page/activity';
        const samePathPush =
          !replace && (!presentation || (section && !isDestinationPageState(location.state)));
        const changesPage = path !== joinPathComponent(location);
        if (changesPage && blockDeparture()) return;
        if (changesPage || samePathPush) {
          const coldPage = { ...OPENED_FROM_OUTSIDE_STATE, ...phoneNavDrawerClosedState };
          void navigate(path, ingress && !warm ? { ...options, state: coldPage } : options);
        }
        return;
      }
      if ('place' in prepared && prepared.place) {
        const { roomId, threadId, mounted, room } = prepared.place;
        if (room?.space) {
          leaveIngress();
          openRoomSettingsDestination(store, roomId, target);
        } else if (
          !ingress &&
          request.initiator !== 'agent' &&
          request.roomSettingsInPlace &&
          room &&
          openRoomSettingsDestination(store, roomId, target)
        ) {
          return;
        } else if (!ingress && mounted) {
          mounted.open(target, request);
        } else {
          if (blockDeparture()) return;
          if (!ingress && environment.openUnhostedRoom?.(roomId, target, request, threadId)) return;
          const path = withSearchParam(environment.roomPath(roomId), { threadId });
          const visitId = randomUuid();
          store.set(pendingRoomDestinationAtom, {
            visitId,
            roomId,
            threadId,
            destination: target,
            request,
          });
          void navigate(path, {
            replace,
            state: { ...state, ...ROOM_DESTINATION_STATE, roomDestinationVisit: visitId },
          });
        }
        return;
      }
      leaveIngress();
      if (openSettingsDestination(store, target, request.settingsRequestId)) return;
      const roomId = request.initiator !== 'agent' ? request.source?.roomId : undefined;
      const spaceId = roomId && getRoom(roomId)?.space ? roomId : undefined;
      const { id, params } = target;
      switch (id) {
        case 'dialog/command-palette':
          store.set(commandPaletteInitialQueryAtom, params.query ?? '');
          store.set(
            commandPaletteOpenAtom,
            isPaletteDestinationMode(params.mode) ? params.mode : 'all'
          );
          break;
        case 'dialog/shortcuts':
          store.set(shortcutHelpOpenAtom, true);
          break;
        case 'dialog/tour': {
          const initialStep = TOUR_STEP_IDS.find((step) => step === params.step);
          store.set(tourAtom, {
            level: params.level === 'quick' ? 'quick' : 'full',
            ...(initialStep ? { initialStep } : {}),
            ...(presentation ? { presentationOnly: true } : {}),
          });
          break;
        }
        case 'dialog/create-room':
          store.set(createRoomModalAtom, { spaceId });
          break;
        case 'dialog/create-space':
          store.set(createSpaceModalAtom, { spaceId, navigateOnCreate: request.navigateOnCreate });
          break;
        case 'dialog/desktop-access':
          store.set(desktopAccessModalAtom, { roomId });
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
        if (ingress && /^\/settings(?:[/?]|$)/.test(href)) {
          // Legacy Settings used the path alone; query parsing belongs to /ui links.
          const legacy = parseDestinationHref(href.split('?')[0] ?? '');
          const page = legacy?.destination.slice('settings/'.length);
          execute(
            { destination: isSettingsPageRequest(page) ? `settings/${page}` : 'settings' },
            'legacy-settings'
          );
          return true;
        }
        const parsed = parseDestinationHref(href, { baseUrl: environment.baseUrl });
        if (
          ingress &&
          parsed &&
          (environment.capabilitiesPending || environment.meetingCapturePending)
        ) {
          const target = resolveDestination(parsed.destination, parsed.params);
          if (target.ok) {
            if (environment.capabilitiesPending && target.settingPage === 'server-accounts')
              return false;
            if (
              environment.meetingCapturePending &&
              platform === 'desktop' &&
              target.settingPage === 'thisMac' &&
              (target.params.setting === 'meetingDetection' ||
                (target.params.setting === undefined && !settings.desktopAccess))
            )
              return false;
          }
        }
        if (
          ingress &&
          environment.waitingForSync &&
          parsed &&
          isRoomDestination(parsed.destination)
        ) {
          const address = parsed.params.room;
          // Workflow needs the first live job snapshot, even in a cached joined room.
          if (address && parsed.destination === 'room/panel/workflow') return false;
          const roomId =
            address && (environment.resolveRoomId ? environment.resolveRoomId(address) : address);
          // A cold URL may arrive before membership is known. Cached joined rooms still open offline.
          if (address && (!roomId || !getRoom(roomId)?.joined)) return false;
        }
        execute(
          parsed && { ...parsed, source, returnToOrigin: true },
          ingress ? 'ingress' : 'open'
        );
        return true;
      },
      evaluate: (request, room) => {
        const result = prepare(request, 'open', room ?? roomHost.current);
        return result.ok ? undefined : result.code;
      },
    };
  }, [environment, registerRoom, store, unsavedAnswers]);
}
