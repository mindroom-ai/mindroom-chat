import { useContext, useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { Box, Button, Icon, Icons, Text } from 'folds';
import type { ChatUiAction } from '../matrix/protocol/chatUiProtocol';
import { ChatUiActionContext, type TextRequest } from './ChatUiActionProvider';
import { copyToClipboard } from '../lib/dom';
import { useRoom } from '../matrix/hooks/useRoom';
import { usePowerLevelsContext } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { StateEvent } from '../matrix/types/room';
import { KitButton } from '../ui/kit/Button';
import { TouchControl } from '../ui/kit/Fields.css';

type CanvasAction = Extract<ChatUiAction, { action: 'show_canvas' }>;

const actionIcon = (action: ChatUiAction) => {
  switch (action.action) {
    case 'show_computer':
      return Icons.Monitor;
    case 'show_canvas':
      return Icons.Category;
    case 'open_settings':
      return Icons.Setting;
    default:
      return Icons.User;
  }
};

/** Canvases off: says so (outside the dimmed notice body), and offers a text-version request. */
function AskForText({ action, request }: { action: CanvasAction; request: TextRequest }) {
  const { t } = useTranslation();
  const text = t('mindroomUi.uiActions.textVersionRequest', { title: action.canvas.title });
  const offerAtom = useMemo(() => request.offer(action.threadId, text), [request, action, text]);
  // Follows the composer: Copy only while it holds other work (or the request), Ask once it is empty.
  const composer = useAtomValue(offerAtom);
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [composer]);
  // No request where no composer shows: an upgraded room, or one this member cannot post in.
  const room = useRoom();
  const permissions = useRoomPermissions(useRoomCreators(room), usePowerLevelsContext());
  const canPost =
    !useStateEvent(room, StateEvent.RoomTombstone) &&
    permissions.event('m.room.message', room.client.getSafeUserId());
  const onClick = () => {
    if (composer === 'empty') request.fill(action, text);
    else void copyToClipboard(text).then(setCopied);
  };
  const status = { empty: 'hint', offered: 'added', busy: copied ? 'copied' : 'kept' } as const;
  return (
    <Box direction="Column" alignItems="Start" gap="200" style={{ marginTop: '0.25rem' }}>
      <Text size="T200" priority="400">
        {t('mindroomUi.uiActions.canvasOff')}
      </Text>
      {canPost && (
        <Box alignItems="Center" gap="300" wrap="Wrap">
          <Button size="300" variant="Secondary" fill="Soft" radii="300" onClick={onClick}>
            <Text size="B300">
              {t(`mindroomUi.uiActions.${composer === 'empty' ? 'askForText' : 'copyRequest'}`)}
            </Text>
          </Button>
          <Text size="T200" priority="400" role="status">
            {t(`mindroomUi.uiActions.askForTextStatus.${status[composer]}`)}
          </Text>
        </Box>
      )}
    </Box>
  );
}

/**
 * The button under an agent's UI request notice ("View computer", "Open canvas", ...). It is
 * shown only to the user the request is for, a canvas's to every joined member, and says why when
 * the action cannot run now.
 */
export function ChatUiActionButton({
  event,
  placement = 'notice',
}: {
  event: MatrixEvent;
  /** The inline canvas places the reason itself; its footer uses a quiet text action. */
  placement?: 'notice' | 'header' | 'footer';
}) {
  const { t } = useTranslation();
  const actions = useContext(ChatUiActionContext);
  const action = actions?.read(event);
  if (!actions || !action) return null;
  if (action.action === 'show_canvas' && actions.textRequest) {
    return placement === 'notice' ? (
      <AskForText action={action} request={actions.textRequest} />
    ) : null;
  }

  let label: string;
  switch (action.action) {
    case 'show_computer':
      label = t('mindroomUi.uiActions.viewComputer', { defaultValue: 'View computer' });
      break;
    case 'show_canvas':
      label = t('mindroomUi.uiActions.openCanvas', { defaultValue: 'Open canvas' });
      break;
    case 'open_settings':
      label = t('commandPalette.actions.openSettings', { defaultValue: 'Open Settings' });
      break;
    default:
      label = t('mindroomUi.uiActions.openMembers', { defaultValue: 'Open Members' });
  }
  const reason = actions.unavailable(action);
  const activate = () => actions.activate(event);
  if (placement === 'footer')
    return (
      <KitButton
        data-inline-canvas-control="open"
        size="sm"
        fill="None"
        className={TouchControl}
        disabled={!!reason}
        onClick={activate}
      >
        {label}
      </KitButton>
    );
  const button = (
    <Button
      data-inline-canvas-control={placement === 'header' ? 'open' : undefined}
      size="300"
      variant="Secondary"
      fill="Soft"
      radii="300"
      disabled={!!reason}
      before={<Icon size="100" src={actionIcon(action)} />}
      onClick={activate}
    >
      <Text size="B300">{label}</Text>
    </Button>
  );
  if (placement === 'header') return button;

  return (
    <Box direction="Column" alignItems="Start" gap="100" style={{ marginTop: '0.5rem' }}>
      {button}
      {reason && (
        <Text size="T200" priority="300" role="note">
          {reason}
        </Text>
      )}
    </Box>
  );
}
