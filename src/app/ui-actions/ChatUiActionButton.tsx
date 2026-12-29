import { resolveDestination } from '../destinations/destinationRegistry';
import { chatUiActionToDestination } from '../matrix/protocol/chatUiProtocol';
import { useContext, useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { Box, Icon, Icons, Text } from 'folds';
import { CanvasIcon } from '../ui/CanvasIcon';
import { KitButton } from '../ui/kit/Button';
import { TouchControl } from '../ui/kit/Fields.css';
import type { ChatUiAction } from '../matrix/protocol/chatUiProtocol';
import { ChatUiActionContext, type TextRequest } from './ChatUiActionProvider';
import { copyToClipboard } from '../lib/dom';
import { useRoom } from '../matrix/hooks/useRoom';
import { usePowerLevelsContext } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { StateEvent } from '../matrix/types/room';

type CanvasAction = Extract<ChatUiAction, { action: 'show_canvas' }>;

const actionIcon = (action: ChatUiAction) => {
  switch (action.action) {
    case 'show_computer':
      return Icons.Monitor;
    case 'show_canvas':
      return CanvasIcon;
    case 'open_settings':
      return Icons.Setting;
    case 'open_destination':
      return Icons.ArrowRight;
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
          <KitButton onClick={onClick}>
            <Text as="span" size="B300">
              {t(`mindroomUi.uiActions.${composer === 'empty' ? 'askForText' : 'copyRequest'}`)}
            </Text>
          </KitButton>
          <Text size="T200" priority="400" role="status">
            {t(`mindroomUi.uiActions.askForTextStatus.${status[composer]}`)}
          </Text>
        </Box>
      )}
    </Box>
  );
}

/**
 * The button under an agent's UI request notice ("Show Computer", "Open canvas", ...). It is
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
  if (action.action === 'show_canvas') {
    label = t('mindroomUi.uiActions.openCanvas', { defaultValue: 'Open canvas' });
  } else {
    const intent = chatUiActionToDestination(action);
    const target = resolveDestination(intent.destination, intent.params);
    label = target.ok ? t(target.labelKey) : t('featureUi.destinations.openLink');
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
    <KitButton
      data-inline-canvas-control={placement === 'header' ? 'open' : undefined}
      disabled={!!reason}
      before={<Icon size="100" src={actionIcon(action)} />}
      onClick={activate}
    >
      <Text as="span" size="B300">
        {label}
      </Text>
    </KitButton>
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
