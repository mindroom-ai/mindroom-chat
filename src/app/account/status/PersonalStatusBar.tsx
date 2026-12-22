import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { ClientEvent, EventType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import * as strip from '../../calls/transcription/MeetingCaptureStatus.css';
import { formatEndTime, minutesToMs } from '../../lib/time';
import { getSyncedReplyPhase } from '../../matrix/client/syncedEdits';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { AgentAvatar } from '../../subagents/AgentAvatar';
import { ownDirectionLine } from '../../ui/directional';
import { IconTooltip } from '../../ui/IconTooltip';
import { KitButton } from '../../ui/kit/Button';
import type { PersonalStatus } from './api';
import { personalStatusAtom, type PersonalStatusControl } from './personalStatusState';
import { StatusSource, useStatusSource } from './StatusSource';
import * as css from './PersonalStatusBar.css';

const MESSAGE_TYPES = new Set<string>([EventType.RoomMessage, EventType.RoomMessageEncrypted]);

/** Asks again soon after an agent wrote in the room: it may have set a status, or answered `/now`. */
function useRefreshAfterReply(room: Room, refresh?: () => void) {
  useEffect(() => {
    if (!refresh) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The sync announces every edit here, also one the SDK holds back from an unopened thread.
    const onEvent = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId || !MESSAGE_TYPES.has(event.getType())) return;
      if (getSyncedReplyPhase(event) === 'live') return;
      if (!isMindroomAgentUserIdForViewer(event.getSender(), room.myUserId)) return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 1_000);
    };
    room.client.on(ClientEvent.Event, onEvent);
    return () => {
      room.client.removeListener(ClientEvent.Event, onEvent);
      clearTimeout(timer);
    };
  }, [room, refresh]);
}

type AgentStatusProps = { control: PersonalStatusControl; status: PersonalStatus };

function AgentStatus({ control, status }: AgentStatusProps) {
  const { t, i18n } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  const { agent } = useStatusSource(status);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<PersonalStatus>();

  const { text, expires_at } = status;
  const save = (input: Parameters<typeof control.save>[0]) => {
    setSaving(true);
    setFailed(undefined);
    void control
      .save(input)
      .catch(() => setFailed(status))
      .finally(() => setSaving(false));
  };
  const keep = () => {
    // The server refuses an end less than a minute away.
    const end = Math.max(Date.parse(expires_at), Date.now() + minutesToMs(2));
    save({ text, expires_at: new Date(end).toISOString() });
  };
  const actions = [
    { label: t('featureUi.personalStatus.change'), icon: Icons.Pencil, run: control.edit },
    { label: t('featureUi.personalStatus.discard'), icon: Icons.Cross, run: () => save(null) },
  ];
  return (
    <div
      role="group"
      aria-label={t('featureUi.personalStatus.title')}
      className={classNames(strip.Strip, css.Bar)}
    >
      <AgentAvatar agent={agent} size="200" radii="Pill" />
      {failed === status ? (
        <Text as="span" size="T200" role="alert" className={classNames(strip.Details, css.Failed)}>
          {t('featureUi.personalStatus.failed')}
        </Text>
      ) : (
        <div className={classNames(strip.Details, css.Details)}>
          <Text as="span" size="B300" title={text} className={css.Line} {...ownDirectionLine}>
            {text}
          </Text>
          <Text as="span" size="T200" priority="300" className={css.Context}>
            {t('featureUi.personalStatus.ends', {
              time: formatEndTime(Date.parse(expires_at), hour24Clock, i18n.language),
            })}
            {' · '}
            <StatusSource status={status} text="setAt" className={css.Line} />
          </Text>
        </div>
      )}
      <div className={classNames(strip.Actions, css.Actions)}>
        <KitButton size="sm" tone="primary" fill="Soft" disabled={saving} onClick={keep}>
          {t('featureUi.personalStatus.keep')}
        </KitButton>
        {actions.map(({ label, icon, run }) => (
          <IconTooltip key={label} label={label}>
            {(triggerRef) => (
              <KitButton
                ref={triggerRef}
                size="sm"
                fill="None"
                aria-label={label}
                disabled={saving}
                onClick={(event) => run(event.currentTarget)}
              >
                <Icon src={icon} size="100" className={css.Glyph} aria-hidden />
                <span className={css.Word}>{label}</span>
              </KitButton>
            )}
          </IconTooltip>
        ))}
      </div>
    </div>
  );
}

/**
 * Under the room header while a status an agent set is active: Keep makes it the person's own,
 * Change opens the dialog and Discard removes it. Their own status shows in the account menu only.
 */
export function PersonalStatusBar({ room }: { room: Room }) {
  const control = useAtomValue(personalStatusAtom);
  useRefreshAfterReply(room, control?.refresh);
  if (!control?.status?.set_by_agent) return null;
  return <AgentStatus control={control} status={control.status} />;
}
