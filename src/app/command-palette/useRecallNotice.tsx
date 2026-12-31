import { useMemo, useState } from 'react';
import { useAuthoritativeClientConfig, useClientConfig } from '../config/useClientConfig';
import { onClientDeactivate } from '../matrix/client/closeClient';
import { useTranslation } from 'react-i18next';
import { Box, config } from 'folds';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import { chosenServerComputers } from '../computer/agentServer';
import { currentChosenServerComputers } from '../computer/computerServiceSettings';
import { useRoomRoutingRevision } from '../computer/useRoomMindroomServer';
import { KitButton } from '../ui/kit/Button';
import {
  hasRecallLogin,
  notifyRecall,
  useRecallOrigins,
  useRecallRuntime,
} from '../search/RecallFeature';
import {
  getRecallSettings,
  recallSessionId,
  recallUnchosen,
  setRecallSettings,
  useRecallSettings,
} from '../search/recallSettings';
import { recallNoticeKey } from '../search/recallSettingsStorage';
import {
  hintedRecallOrigins,
  probeMindroomRecall,
  recallRouteCurrent,
  siteRecallOrigins,
} from '../search/recallSetup';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';

/** A pressed button goes away or turns off, so `focusField` first puts focus in the search field. */
export function useRecallNotice(visible: boolean, focusField: () => void) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const session = recallSessionId(mx);
  const settings = useRecallSettings(session);
  const { runtime } = useRecallRuntime(mx);
  const roomId = useSelectedRoom();
  const key = session ? recallNoticeKey(session) : '';
  const storage = getSafeLocalStorage();
  const [hidden, setHidden] = useState(() => !!key && getStorageItemSafe(storage, key) !== null);

  const status = runtime?.meaning?.status();
  const automatic = status?.ready && settings.mode === 'keywords' && runtime?.automatic;
  const failedChoice = runtime?.failedChoice === settings;
  const offer =
    visible && !hidden && runtime
      ? recallUnchosen(session) && !runtime.automatic && !failedChoice && !runtime.checking
      : false;
  const authority = useAuthoritativeClientConfig();
  const computers = chosenServerComputers(useClientConfig(), authority);
  const revision = useRoomRoutingRevision(mx, !!offer);
  const hinted = useMemo(() => {
    void revision;
    const ordered = (room?: string) => hintedRecallOrigins(mx, computers, room).sort();
    return offer ? [...(roomId ? ordered(roomId) : []), ...ordered()] : [];
  }, [computers, mx, offer, revision, roomId]);
  const { origins } = useRecallOrigins(!!hinted.length);
  if (!visible || !runtime) return undefined;
  const failed = failedChoice || ((settings.mode === 'meaning' || runtime.worked) && status?.state);
  if (navigator.onLine && failed) return t('recall.unavailable');
  const checking = runtime.checking;
  const named = siteRecallOrigins(authority);
  const candidate = hinted.find((url) => origins.includes(url));
  const origin = automatic || checking || (!origins.some((url) => named?.has(url)) && candidate);
  if (!session || hidden || !origin) return undefined;
  const change = async () => {
    if (!hasRecallLogin(mx, session) || !recallUnchosen(session) || runtime.checking) return;
    if (automatic) {
      try {
        setRecallSettings(session, { mode: 'keywords' });
      } catch {
        runtime.failedChoice = getRecallSettings(session);
        notifyRecall(mx);
      }
      return;
    }
    if (runtime.automatic !== undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const unlisten = onClientDeactivate(mx, () => controller.abort());
    runtime.checking = origin;
    notifyRecall(mx);
    const authorize = () =>
      !signal.aborted &&
      hasRecallLogin(mx, session) &&
      recallUnchosen(session) &&
      recallRouteCurrent(mx, origin) &&
      hintedRecallOrigins(mx, currentChosenServerComputers()).includes(origin);
    try {
      const { approval } = await probeMindroomRecall(mx, origin, signal, authorize);
      if (authorize()) setRecallSettings(session, { mode: 'meaning', approval });
    } catch {
      if (authorize()) runtime.failedChoice = settings;
    } finally {
      unlisten();
      runtime.checking = undefined;
      notifyRecall(mx);
    }
  };
  return (
    <div>
      <div dir="auto">
        {t(automatic ? 'recall.automaticNotice' : 'recall.meaningOffer', {
          host: new URL(origin).host,
        })}
      </div>
      <div>{t('recall.meaningDisclosure')}</div>
      <Box
        gap="200"
        wrap="Wrap"
        style={{ marginBlockStart: config.space.S200 }}
        onClickCapture={focusField}
      >
        <KitButton size="sm" disabled={!!checking} onClick={() => void change()}>
          {t(automatic ? 'recall.turnMeaningOff' : 'recall.turnMeaningOn')}
        </KitButton>
        <KitButton
          size="sm"
          fill="None"
          disabled={!!checking}
          onClick={() => {
            setHidden(true);
            setStorageItemSafe(storage, key, '1');
          }}
        >
          {t('recall.dismissMeaning')}
        </KitButton>
      </Box>
    </div>
  );
}
