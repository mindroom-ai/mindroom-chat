import { Switch } from '../ui/kit/Switch';
import { useState } from 'react';
import { useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Box, Spinner, Text, color, config } from 'folds';
import { Dialog, Header } from '../ui/glass/GlassPrimitives';
import { SheetTitleBar } from '../ui/DialogChrome.css';
import { ModalLayer } from '../ui/ModalLayer';
import { KitButton } from '../ui/kit/Button';
import { CriticalSpinner } from '../ui/kit/Button.css';
import { SheetActions } from '../ui/kit/PropertyList';
import { SettingTile } from '../ui/SettingTile';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { useCallActions } from '../calls/callStore';
import { useAlive } from '../lib/hooks/useAlive';
import { describeKnownError } from '../lib/describeError';
import { ErrorDetail } from '../ui/ErrorDetail';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { useRoomExit } from '../navigation/useRoomExit';
import { forgetRoomIssueAtom } from './ForgetRoomNotice';
import { knownPreviewName } from './roomPreviewName';
import { ownDirectionLine, revealDirectionControls } from '../ui/directional';

type LeaveRoomPromptProps = {
  roomId: string;
  /** Runs once the server confirmed the leave, so the caller can move away from the room. */
  onLeft: () => void;
  requestClose: () => void;
};

type LeaveState = { kind: 'idle' } | { kind: 'leaving' } | { kind: 'failed'; reason: unknown };

const HEADING_ID = 'leave-room-prompt-heading';
const bodyPadding = `${config.space.S200} ${config.space.S400} ${config.space.S400}`;

/**
 * Asks before leaving a room or a space; a failed leave stays in the dialog with the server's
 * reason. A room can be forgotten too (Matrix spec, `/forget`): it then leaves the account's room
 * list and history for good, though the person may join again later where the room allows it. A
 * space's rooms stay joined when it is left.
 */
export function LeaveRoomPrompt({ roomId, onLeft, requestClose }: LeaveRoomPromptProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const { leaveRoom } = useCallActions(client);
  const startExit = useRoomExit();
  const store = useStore();
  const room = client.getRoom(roomId);
  const space = room?.isSpaceRoom() ?? false;
  const roomName = room?.name ? revealDirectionControls(room.name) : undefined;
  const strings = space ? 'sharedUi.leaveSpacePrompt' : 'sharedUi.leaveRoomPrompt';
  const isMounted = useAlive();
  const [leaveState, setLeaveState] = useState<LeaveState>({ kind: 'idle' });
  const [forget, setForget] = useState(false);
  const listed = [...(store.get(roomToParentsAtom).get(roomId) ?? [])].some((id) => {
    const parent = client.getRoom(id);
    return parent && !parent.isSpaceRoom();
  });
  const leaving = leaveState.kind === 'leaving';

  const confirmLeave = () => {
    if (leaving) return;
    setLeaveState({ kind: 'leaving' });
    const label = forget ? knownPreviewName(room) : undefined;
    const finish = space ? undefined : startExit(roomId);
    void leaveRoom(roomId).then(
      () => {
        finish?.(true);
        if (isMounted()) onLeft();
        if (forget && !isClientDeactivated(client)) {
          // A Join or DeleteRoom can retire this attempt before its request settles.
          const attempt = { client, label };
          store.set(forgetRoomIssueAtom, (issues) => new Map(issues).set(roomId, attempt));
          void client.forget(roomId).catch((error: unknown) => {
            store.set(forgetRoomIssueAtom, (issues) =>
              issues.get(roomId) === attempt && !isClientDeactivated(client)
                ? new Map(issues).set(roomId, { ...attempt, error })
                : issues
            );
          });
        }
      },
      (failure: unknown) => {
        finish?.(false);
        if (isMounted()) setLeaveState({ kind: 'failed', reason: failure });
      }
    );
  };

  return (
    <ModalLayer
      role="alertdialog"
      aria-labelledby={HEADING_ID}
      aria-describedby={
        roomName ? `${HEADING_ID}-target ${HEADING_ID}-question` : `${HEADING_ID}-question`
      }
      busy={leaving}
      onClose={requestClose}
    >
      <Dialog
        style={{
          inlineSize: 'min(25rem, calc(100vi - 2rem))',
          maxInlineSize: 'none',
          maxBlockSize: 'calc(100dvb - 2rem)',
          overflow: 'auto',
        }}
      >
        <Header size="500" className={SheetTitleBar}>
          <Text id={HEADING_ID} as="h2" size="H4" style={{ flexGrow: 1 }}>
            {t(
              space ? 'sharedUi.leaveSpacePrompt.leaveSpace' : 'sharedUi.leaveRoomPrompt.leaveRoom'
            )}
          </Text>
        </Header>
        <Box direction="Column" gap="400" style={{ padding: bodyPadding }}>
          {roomName && (
            <Text id={`${HEADING_ID}-target`} size="H5" truncate {...ownDirectionLine}>
              {roomName}
            </Text>
          )}
          <Text id={`${HEADING_ID}-question`} size="T300" priority="400">
            {t(
              space
                ? 'sharedUi.leaveSpacePrompt.areYouSureYouWantToLeaveThisSpace'
                : 'sharedUi.leaveRoomPrompt.personalDescription'
            )}
          </Text>
          {!space && listed && (
            <Text size="T300" priority="400">
              {t('sharedUi.leaveRoomPrompt.listingRemains')}
            </Text>
          )}
          {!space && (
            <SettingTile
              title={t('sharedUi.leaveRoomPrompt.forget')}
              description={t('sharedUi.leaveRoomPrompt.forgetDescription')}
              after={
                <Switch
                  tone="critical"
                  aria-label={t('sharedUi.leaveRoomPrompt.forget')}
                  checked={forget}
                  disabled={leaving}
                  onChange={setForget}
                />
              }
            />
          )}
          {leaveState.kind === 'failed' && (
            <Text size="T300" role="alert" style={{ color: color.Critical.Main }}>
              {t(`${strings}.leaveFailed`, {
                error: describeKnownError(t, leaveState.reason) ?? '',
              })}
              <ErrorDetail error={leaveState.reason} />
            </Text>
          )}
          <SheetActions layout="stacked">
            <KitButton
              tone="critical"
              fill="Solid"
              disabled={leaving}
              onClick={confirmLeave}
              before={
                leaving ? (
                  <Spinner variant="Critical" fill="Solid" size="200" className={CriticalSpinner} />
                ) : undefined
              }
            >
              {t(
                leaving
                  ? `${strings}.leaving`
                  : forget
                    ? 'sharedUi.leaveRoomPrompt.leaveAndForget'
                    : `${strings}.leave`
              )}
            </KitButton>
            <KitButton tone="neutral" disabled={leaving} onClick={requestClose}>
              {t('sharedUi.roomCard.cancel')}
            </KitButton>
          </SheetActions>
        </Box>
      </Dialog>
    </ModalLayer>
  );
}
