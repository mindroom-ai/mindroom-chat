import { useMemo } from 'react';
import { Box, Switch, Text } from 'folds';
import { useAtom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import { useMindroomDeploymentRoute } from '../../computer/useMindroomDeploymentRoute';
import { roomMindroomSignals, useRoomRoutingRevision } from '../../computer/useRoomMindroomServer';
import type { MeetingCaptureStatus } from '../../lib/meetingCaptureTypes';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { createSessionId } from '../../matrix/session/sessions';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { getMeetingDetectionAtom } from '../../preferences/meetingDetection';
import { isolateInSentence } from '../../ui/directional';
import { SettingTile } from '../../ui/SettingTile';
import { KitButton } from '../../ui/kit/Button';
import { Select } from '../../ui/kit/Select';
import { meetingRoomEligible } from './meetingCaptureRoute';
import {
  recheckLocalWatcher,
  useLocalMeetingWatcherStatus,
  type MeetingCaptureControls,
} from './meetingCaptureState';

const copy = 'featureUi.settings.meetingDetection';
const audioKinds = ['microphone', 'systemAudio'] as const;

const useDestinationOptions = (client: MatrixClient, roomId: string | null) => {
  const roomIds = useAtomValue(navigationRoomsAtom);
  const deployment = useMindroomDeploymentRoute(client);
  const revision = useRoomRoutingRevision(client, true, true);
  return useMemo(() => {
    void revision;
    const hasSignal = deployment ? undefined : roomMindroomSignals(client);
    const rooms = roomIds
      .map((id) => client.getRoom(id))
      .filter(meetingRoomEligible)
      .filter((room) => !hasSignal || hasSignal(room))
      .map((room) => ({
        value: room.roomId,
        label: room.name,
        ts: room.getLastActiveTimestamp(),
      }))
      .sort((a, b) => b.ts - a.ts || a.label.localeCompare(b.label));
    const unlisted = !!roomId && !rooms.some(({ value }) => value === roomId);
    const options = unlisted
      ? [{ value: roomId, label: client.getRoom(roomId)?.name ?? roomId, disabled: true }, ...rooms]
      : rooms;
    const counts = new Map<string, number>();
    for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
    return {
      unlisted,
      options: options.map((option) => ({
        ...option,
        label:
          (counts.get(option.label) ?? 0) > 1
            ? `${isolateInSentence(option.label)} (${isolateInSentence(option.value)})`
            : option.label,
      })),
    };
  }, [client, deployment, revision, roomIds, roomId]);
};

type Props = {
  permissions: MeetingCaptureStatus['permissions'];
  permission: MeetingCaptureControls['permission'];
};

export function MeetingDetectionSettings({ permissions, permission }: Props) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const userId = client.getUserId();
  const [pref, setPref] = useAtom(
    getMeetingDetectionAtom(userId ? createSessionId(client.getHomeserverUrl(), userId) : '')
  );
  const { enabled, roomId } = pref;
  const { options, unlisted } = useDestinationOptions(client, roomId);
  const status = useLocalMeetingWatcherStatus();
  const local = status?.roomId === roomId ? status : undefined;
  const phase = !enabled ? 'off' : !roomId ? 'noRoom' : (local?.phase ?? 'checking');
  const destination = phase === 'ready' ? local?.destination : undefined;
  const title = t(`${copy}.title`);
  const pickerLabel = t(`${copy}.destination`);
  return (
    <>
      <SettingTile
        focusId="meetingDetection"
        title={title}
        description={t(`${copy}.description`)}
        after={
          <Switch
            variant="Primary"
            aria-label={title}
            value={enabled}
            onChange={(on: boolean) => setPref({ ...pref, enabled: on })}
          />
        }
      />
      <SettingTile
        title={pickerLabel}
        description={
          destination &&
          t(`${copy}.${destination.personal ? 'private' : 'shared'}`, { name: destination.label })
        }
        wrapAfter
        after={
          <Select
            ariaLabel={pickerLabel}
            value={roomId ?? undefined}
            placeholder={t(`${copy}.phase.noRoom`)}
            options={options}
            searchable
            clearable
            onChange={(id) => setPref({ ...pref, roomId: id })}
            onClear={() => setPref({ ...pref, roomId: null })}
          />
        }
      >
        {unlisted && (
          <Text size="T200" priority="300">
            {t(`${copy}.unlisted`)}
          </Text>
        )}
        <Box gap="200" alignItems="Center" wrap="Wrap">
          <Text as="span" size="T200" role="status">
            {t(`${copy}.phase.${phase}`)}
          </Text>
          {phase === 'unavailable' && (
            <KitButton size="sm" onClick={() => recheckLocalWatcher(client)}>
              {t(`${copy}.retry`)}
            </KitButton>
          )}
        </Box>
        {phase === 'unavailable' && local?.reason && (
          <Text size="T200" priority="300">
            {t(`${copy}.reason.${local.reason}`)}
          </Text>
        )}
      </SettingTile>
      {audioKinds.map((kind) => {
        const state = permissions[kind];
        return (
          <SettingTile
            key={kind}
            title={t(
              kind === 'microphone' ? 'featureUi.calls.devices.microphone' : `${copy}.systemAudio`
            )}
            description={t(`${copy}.permission.${state === 'not-determined' ? 'unknown' : state}`)}
            after={
              (state === 'denied' || state === 'restricted') && (
                <KitButton
                  size="sm"
                  onClick={() => permission(kind === 'microphone' ? kind : 'system-audio')}
                >
                  {t('featureUi.quickCapture.screenshot.openSettings')}
                </KitButton>
              )
            }
            wrapAfter
          />
        );
      })}
    </>
  );
}
