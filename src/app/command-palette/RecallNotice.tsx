import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import { useComputerServicePreference } from '../computer/computerServiceSettings';
import { useRoomRoutingRevision } from '../computer/useRoomMindroomServer';
import { KitButton } from '../ui/kit/Button';
import { hasRecallLogin, useRecallRuntime } from '../search/RecallFeature';
import {
  recallSessionId,
  recallUnchosen,
  setRecallSettings,
  useRecallSettings,
} from '../search/recallSettings';
import { recallNoticeKey } from '../search/recallSettingsStorage';
import {
  firstSiteRecallOrigin,
  hintedRecallOrigins,
  probeMindroomRecall,
} from '../search/recallSetup';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';

export function useRecallNotice(visible: boolean) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const session = recallSessionId(mx);
  const settings = useRecallSettings(session);
  const { runtime } = useRecallRuntime(mx);
  const roomId = useSelectedRoom();
  const [saved] = useComputerServicePreference();
  const key = session && recallNoticeKey(session);
  const storage = getSafeLocalStorage();
  const [hidden, setHidden] = useState(() => !!key && getStorageItemSafe(storage, key) !== null);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState<string>();
  const probe = useRef<AbortController>(undefined);
  const status = runtime?.meaning?.status();
  const automatic = status?.ready && runtime?.automatic;
  const offer =
    visible &&
    runtime?.automatic === undefined &&
    !!runtime &&
    !hidden &&
    !failed &&
    recallUnchosen(session) &&
    !firstSiteRecallOrigin();
  useRoomRoutingRevision(mx, offer);
  useEffect(() => () => probe.current?.abort(), [mx]);
  useEffect(() => {
    if (visible && automatic && key && !hidden) setStorageItemSafe(storage, key, '1');
  }, [automatic, key, hidden, storage, visible]);
  if (!visible) return undefined;
  if (failed || (status?.state && (settings.mode === 'meaning' || runtime?.worked)))
    return t('recall.unavailable');
  if (!session || !key || hidden) return undefined;
  const origins = offer ? hintedRecallOrigins(mx) : [];
  const selected = offer && roomId ? hintedRecallOrigins(mx, roomId).sort()[0] : undefined;
  const origin =
    automatic ||
    checking ||
    (saved && origins.includes(saved) ? saved : (selected ?? origins.sort()[0]));
  if (!origin) return undefined;
  const change = async () => {
    if (!hasRecallLogin(mx, session) || !recallUnchosen(session) || probe.current) return;
    if (automatic) {
      try {
        setRecallSettings(session, { mode: 'keywords' });
      } catch {
        runtime?.meaning?.stop();
        setFailed(true);
      }
      return;
    }
    if (firstSiteRecallOrigin() || !hintedRecallOrigins(mx).includes(origin)) return;
    const controller = new AbortController();
    probe.current = controller;
    setChecking(origin);
    const { signal } = controller;
    const authorize = () =>
      !signal.aborted &&
      hasRecallLogin(mx, session) &&
      recallUnchosen(session) &&
      !firstSiteRecallOrigin();
    try {
      const { approval } = await probeMindroomRecall(mx, origin, signal, authorize);
      if (authorize()) setRecallSettings(session, { mode: 'meaning', approval });
    } catch {
      if (authorize()) setFailed(true);
    } finally {
      probe.current = undefined;
      if (!signal.aborted) setChecking(undefined);
    }
  };
  const dismiss = () => {
    setHidden(true);
    setStorageItemSafe(storage, key, '1');
  };
  return (
    <div>
      <div dir="auto">
        {t(automatic ? 'recall.automaticNotice' : 'recall.meaningOffer', {
          host: new URL(origin).host,
        })}
      </div>
      <div>{t('recall.meaningDisclosure')}</div>
      <KitButton size="sm" disabled={!!checking} onClick={() => void change()}>
        {t(automatic ? 'recall.turnMeaningOff' : 'recall.turnMeaningOn')}
      </KitButton>
      {!automatic && (
        <KitButton size="sm" fill="None" disabled={!!checking} onClick={dismiss}>
          {t('recall.dismissMeaning')}
        </KitButton>
      )}
    </div>
  );
}
