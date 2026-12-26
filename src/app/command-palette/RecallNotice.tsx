import { useMemo, useState } from 'react';
import { useOptionalClientConfig } from '../config/useClientConfig';
import { onClientDeactivate } from '../matrix/client/closeClient';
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
  const key = session ? recallNoticeKey(session) : '';
  const storage = getSafeLocalStorage();
  const [hidden, setHidden] = useState(() => !!key && getStorageItemSafe(storage, key) !== null);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState<string>();
  const status = runtime?.meaning?.status();
  const automatic = status?.ready && settings.mode === 'keywords' && runtime?.automatic;
  const offer =
    visible &&
    !!runtime &&
    runtime.automatic === undefined &&
    !hidden &&
    !failed &&
    recallUnchosen(session) &&
    !firstSiteRecallOrigin();
  const revision = useRoomRoutingRevision(mx, !!offer);
  const config = useOptionalClientConfig();
  const candidate = useMemo(() => {
    void revision;
    if (!offer) return undefined;
    const origins = hintedRecallOrigins(mx, undefined, config);
    if (saved && origins.includes(saved)) return saved;
    const selected = roomId ? hintedRecallOrigins(mx, roomId, config).sort()[0] : undefined;
    return selected ?? origins.sort()[0];
  }, [config, mx, offer, revision, roomId, saved]);
  if (!visible) return undefined;
  if (
    navigator.onLine &&
    (failed || (status?.state && (settings.mode === 'meaning' || runtime?.worked)))
  )
    return t('recall.unavailable');
  const origin = automatic || checking || candidate;
  if (!session || hidden || !origin) return undefined;
  const change = async () => {
    if (!hasRecallLogin(mx, session) || !recallUnchosen(session) || checking) return;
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
    const unlisten = onClientDeactivate(mx, () => controller.abort());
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
      unlisten();
      setChecking(undefined);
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
    </div>
  );
}
