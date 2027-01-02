import { useMemo, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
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
} from '../search/recallSetup';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';

// A tap can finish while the palette is closed, without a history runtime.
const offers = new WeakMap<MatrixClient, { checking?: string; failed?: true }>();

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

  const unchosen = recallUnchosen(session);
  const { checking, failed } = offers.get(mx) ?? {};
  const offer = visible && !hidden && unchosen && !checking && !failed;
  const authority = useAuthoritativeClientConfig();
  const computers = chosenServerComputers(useClientConfig(), authority);
  const revision = useRoomRoutingRevision(mx, offer);
  const hinted = useMemo(() => {
    void revision;
    const ordered = (room?: string) => hintedRecallOrigins(mx, computers, room).sort();
    return offer ? [...(roomId ? ordered(roomId) : []), ...ordered()] : [];
  }, [computers, mx, offer, revision, roomId]);
  const { origins } = useRecallOrigins(!!hinted.length);
  if (!visible) return undefined;
  if (navigator.onLine) {
    if (unchosen && failed)
      return `${t('recall.setupFailed')} ${t('settings.title')} → ${t('featureUi.settings.menu.pages.storage')} → ${t('recall.title')}`;
    if (settings.mode === 'meaning' && runtime?.meaning?.status().state)
      return t('recall.unavailable');
  }
  const origin = checking ?? hinted.find((url) => origins.includes(url));
  if (!session || !unchosen || hidden || !origin) return undefined;
  const change = async () => {
    if (!hasRecallLogin(mx, session) || !recallUnchosen(session) || offers.get(mx)?.checking)
      return;
    const controller = new AbortController();
    const { signal } = controller;
    const unlisten = onClientDeactivate(mx, () => controller.abort());
    offers.set(mx, { checking: origin });
    notifyRecall(mx);
    const authorize = () =>
      !signal.aborted &&
      hasRecallLogin(mx, session) &&
      recallUnchosen(session) &&
      recallRouteCurrent(mx, origin) &&
      hintedRecallOrigins(mx, currentChosenServerComputers()).includes(origin);
    let rejected = false;
    try {
      const { approval } = await probeMindroomRecall(mx, origin, signal, authorize);
      if (authorize()) setRecallSettings(session, { mode: 'meaning', approval });
    } catch {
      rejected = authorize();
    } finally {
      unlisten();
      if (rejected) offers.set(mx, { failed: true });
      else offers.delete(mx);
      notifyRecall(mx);
    }
  };
  return (
    <div>
      <div dir="auto">
        {t('recall.meaningOffer', {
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
          {t('recall.turnMeaningOn')}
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
