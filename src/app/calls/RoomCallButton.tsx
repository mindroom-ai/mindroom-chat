import { IconButton } from '../ui/glass/GlassPrimitives';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { Badge, Icon, Icons, Text } from 'folds';
import { IconTooltip } from '../ui/IconTooltip';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useAllowKeptThreadReplacement } from '../navigation/unsavedMessageAnswers';
import { isActiveCallShownIn, useActiveCall, useCallPanel, useRoomCallMembers } from './callStore';
import { callUserIds } from './callMemberships';
import {
  useCallViewFloats,
  useCallWindowMinimized,
  useExpandCallWindow,
} from './window/callWindowState';

// On the button's top end corner, like the Members button's join requests.
const countBadgeStyle = {
  position: 'absolute',
  top: 0,
  insetInlineEnd: 0,
  pointerEvents: 'none',
} as const;

/**
 * The room header's call button. It opens the call panel: to start a call, to join the one
 * running in the room (with how many people are in it), or to show the call this device is in.
 * A floating window minimized to its bar on this room's call view is shown, not hidden.
 */
export function RoomCallButton({ room }: { room: Room }) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const active = useActiveCall();
  const [open, setOpen] = useCallPanel(room.roomId);
  const people = callUserIds(useRoomCallMembers(mx, room)).length;
  const inCall = isActiveCallShownIn(active, room.roomId);
  const floats = useCallViewFloats();
  const minimized = useCallWindowMinimized() && floats;
  const expand = useExpandCallWindow();
  const allowKeptThreadReplacement = useAllowKeptThreadReplacement();
  const shown = open && !minimized;
  const toggle = () => {
    // Always let the person get back to the controls of an active call.
    if (!open && !floats && !inCall && !allowKeptThreadReplacement()) return;
    if (open && minimized) expand();
    else setOpen(!open);
  };

  let label = t('featureUi.calls.header.startCall');
  if (inCall) {
    label = shown ? t('featureUi.calls.header.hideCall') : t('featureUi.calls.header.showCall');
  } else if (people > 0) {
    label = t('featureUi.calls.header.joinCallCount', { count: people });
  }
  const live = inCall || people > 0;

  return (
    <IconTooltip label={label} size="T200">
      {(anchorRef) => (
        <IconButton
          ref={anchorRef}
          size="400"
          radii="300"
          variant={live ? 'Success' : 'Surface'}
          fill={live || shown ? 'Soft' : 'None'}
          aria-label={label}
          aria-expanded={shown}
          data-room-call-button=""
          onClick={toggle}
          style={{ position: 'relative' }}
        >
          <Icon size="400" src={Icons.Phone} filled={inCall} />
          {!inCall && people > 0 && (
            <Badge
              style={countBadgeStyle}
              size="200"
              variant="Success"
              fill="Solid"
              radii="Pill"
              aria-hidden="true"
            >
              <Text size="L400">{people}</Text>
            </Badge>
          )}
        </IconButton>
      )}
    </IconTooltip>
  );
}
