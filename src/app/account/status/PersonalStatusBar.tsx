import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Text } from 'folds';
import { ClientEvent, EventType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { formatEndTime, minutesToMs } from '../../lib/time';
import { getSyncedReplyPhase } from '../../matrix/client/syncedEdits';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { getMemberDisplayName } from '../../matrix/room';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { IsolatedText, isolateInSentence } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import type { PersonalStatus } from './api';
import { personalStatusAtom } from './personalStatusState';
import * as css from './PersonalStatusBar.css';

const MAX_TEXT = 60;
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

/**
 * Under the room header while a status an agent set is active: Keep makes it the person's own,
 * Change opens the dialog and Discard removes it. Their own status shows in the account menu only.
 */
export function PersonalStatusBar({ room }: { room: Room }) {
  const { t, i18n } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  const control = useAtomValue(personalStatusAtom);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<PersonalStatus>();
  useRefreshAfterReply(room, control?.refresh);
  const status = control?.status;
  const agent = status?.set_by_agent;
  if (!status || !agent) return null;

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
  const name =
    getMemberDisplayName(room, agent) ??
    room.client.getUser(agent)?.displayName ??
    getMxIdLocalPart(agent) ??
    agent;
  const letters = [...text];
  const shownText =
    letters.length > MAX_TEXT ? `${letters.slice(0, MAX_TEXT).join('').trimEnd()}…` : text;
  return (
    <div role="group" aria-label={t('featureUi.personalStatus.title')} className={css.Bar}>
      <Text as="div" size="T200" className={css.Sentence} title={text}>
        <IsolatedText
          text={t('featureUi.personalStatus.setBy', {
            name: isolateInSentence(name),
            text: isolateInSentence(shownText),
            time: formatEndTime(Date.parse(expires_at), hour24Clock, i18n.language),
          })}
        />
        {failed === status && (
          <span role="alert" className={css.Failed}>
            {t('featureUi.personalStatus.failed')}
          </span>
        )}
      </Text>
      <div className={css.Actions}>
        <KitButton size="sm" tone="primary" disabled={saving} onClick={keep}>
          {t('featureUi.personalStatus.keep')}
        </KitButton>
        <KitButton
          size="sm"
          fill="None"
          disabled={saving}
          onClick={(event) => control.edit(event.currentTarget)}
        >
          {t('featureUi.personalStatus.change')}
        </KitButton>
        <KitButton size="sm" fill="None" disabled={saving} onClick={() => save(null)}>
          {t('featureUi.personalStatus.discard')}
        </KitButton>
      </div>
    </div>
  );
}
