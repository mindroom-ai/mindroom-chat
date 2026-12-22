import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Text } from 'folds';
import { EventType, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { formatEndTime } from '../../lib/time';
import { createDecryptionWaits, isAwaitingDecryption } from '../../matrix/decryptionWaits';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { isAiRunStreaming } from '../../matrix/protocol/aiRun';
import { getMemberDisplayName } from '../../matrix/room';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { IsolatedText, isolateInSentence } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import { personalStatusAtom } from './personalStatusState';
import * as css from './PersonalStatusBar.css';

const MAX_TEXT = 60;

/** Asks again soon after an agent's reply in the room ends: the agent may have set a status. */
function useRefreshAfterReply(room: Room, refresh?: () => void) {
  useEffect(() => {
    if (!refresh) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const decryptions = createDecryptionWaits();
    const consider = (event: MatrixEvent) => {
      if (event.getType() !== (EventType.RoomMessage as string)) return;
      if (isAiRunStreaming(event.getContent())) return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 1_000);
    };
    const onTimeline = (event: MatrixEvent, _room?: Room, toStart?: boolean) => {
      if (toStart || !isMindroomAgentUserIdForViewer(event.getSender(), room.myUserId)) return;
      if (isAwaitingDecryption(event)) decryptions.wait(event, 60_000, () => consider(event));
      else consider(event);
    };
    room.on(RoomEvent.Timeline, onTimeline);
    return () => {
      room.removeListener(RoomEvent.Timeline, onTimeline);
      decryptions.stop();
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
  const [failed, setFailed] = useState(false);
  useRefreshAfterReply(room, control?.refresh);
  const agent = control?.status?.set_by_agent;
  if (!control?.status || !agent) return null;

  const { text, expires_at } = control.status;
  const save = (input: Parameters<typeof control.save>[0]) => {
    setSaving(true);
    setFailed(false);
    void control
      .save(input)
      .catch(() => setFailed(true))
      .finally(() => setSaving(false));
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
        {failed && (
          <span role="alert" className={css.Failed}>
            {t('featureUi.personalStatus.failed')}
          </span>
        )}
      </Text>
      <div className={css.Actions}>
        <KitButton
          size="sm"
          tone="primary"
          disabled={saving}
          onClick={() => save({ text, expires_at })}
        >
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
