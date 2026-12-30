import { useRef, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { KitButton } from '../ui/kit/Button';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomName } from '../matrix/hooks/useRoomMeta';
import { type PartLoadRetry, lazyPart } from '../lib/lazyPart';
import { revealDirectionControls } from '../ui/directional';
import { PartUnavailable } from '../ui/PartUnavailable';
import { usePanelFrame } from '../ui/panels/panelFrameContext';
import { callHomeRoomId, isActiveCallShownIn, useActiveCall, useCallActions } from './callStore';
import type { CallPanel } from './CallPanel';
import { CallViewChrome, useCallPanelFocusState } from './CallViewChrome';
import { useCallWindowFrame } from './window/callWindowFrame';
import { useFocusHandOff } from './window/callWindowState';

/**
 * Without its chunk (offline when the panel is first needed) the call panel says so and offers
 * Retry. A call already on in this room gets End too, as the panel's own End did not load and Retry
 * may not reload. In the floating window it keeps the window's title bar (which moves it, with
 * Dock, Minimize and Close) and, minimized, the window's line with Expand and Close.
 */
export function CallPanelUnavailable({
  room,
  onClose,
  retryLoad,
}: ComponentProps<typeof CallPanel> & PartLoadRetry) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const { endCall } = useCallActions(mx);
  const active = useActiveCall();
  const callHere = isActiveCallShownIn(active, room.roomId);
  const frame = useCallWindowFrame();
  const title = revealDirectionControls(useRoomName(callHere && active ? active.call.room : room));
  const dismissRef = useRef<HTMLButtonElement>(null);
  const panelFrame = usePanelFrame();
  const { ready: panelReady } = useCallPanelFocusState(
    room.roomId,
    panelFrame?.layout === 'folded'
  );
  useFocusHandOff(
    !frame && panelReady ? 'panel' : undefined,
    () => dismissRef.current?.focus(),
    room.roomId
  );
  const unavailable = (
    <PartUnavailable retryLoad={retryLoad}>
      {callHere && (
        <KitButton
          type="button"
          tone="critical"
          onClick={() => {
            // The call is over for this device either way; a failed leave leaves nothing to do.
            endCall().catch(() => undefined);
          }}
        >
          <Text as="span" size="B300">
            {t('featureUi.call.callControls.end')}
          </Text>
        </KitButton>
      )}
      <KitButton ref={dismissRef} type="button" fill="None" onClick={onClose}>
        <Text as="span" size="B300">
          {t('featureUi.calls.panel.dismiss')}
        </Text>
      </KitButton>
    </PartUnavailable>
  );
  if (!frame) return unavailable;
  // The call shown here docks where the loaded view's does: an agent call into the conversation it
  // started from.
  const home =
    callHere && active
      ? { roomId: callHomeRoomId(active), threadId: active.origin?.threadId }
      : { roomId: room.roomId };
  return (
    <CallViewChrome roomId={room.roomId} title={title} onClose={onClose} home={home}>
      {unavailable}
    </CallViewChrome>
  );
}

/**
 * The call panel, shared by the room's side panel and the floating window. Calls load on first
 * use, so rooms without one never load them; the chunk keeps the name of `./CallPanel`.
 */
export const CallPanelPart = lazyPart(
  () => import('./CallPanel').then((module) => ({ default: module.CallPanel })),
  CallPanelUnavailable
);
