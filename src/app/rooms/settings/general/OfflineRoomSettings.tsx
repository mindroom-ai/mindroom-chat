import { Switch } from '../../../ui/kit/Switch';
import { useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Box, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { SheetTitleBar } from '../../../ui/DialogChrome.css';
import { ModalLayer } from '../../../ui/ModalLayer';
import { KitButton } from '../../../ui/kit/Button';
import { CriticalButtonSpinner } from '../../../ui/kit/CriticalButtonSpinner';
import { SheetActions } from '../../../ui/kit/PropertyList';
import { Actions } from '../../../ui/kit/PropertyList.css';
import { Dialog, Header } from '../../../ui/glass/GlassPrimitives';
import { useSyncEngine } from '../../../event-store/engine/engineContext';
import { useRecallSettings } from '../../../search/recallSettings';
import type { OfflineRoomSnapshot } from '../../../event-store/engine/roomOffline';

type OfflineRoomSettingsProps = {
  roomId: string;
};

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

const formatBytes = (bytes: number): string => {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < SIZE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const rounded = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${SIZE_UNITS[unit]}`;
};

const OFFLINE_KEY = 'featureUi.roomSettings.general.offline';

/** Message keys for the engine statuses that pause or block saving. */
const PAUSE_MESSAGE_KEYS = {
  error: `${OFFLINE_KEY}.errorPause`,
  hidden: `${OFFLINE_KEY}.backgroundPause`,
  limited: `${OFFLINE_KEY}.connectionPause`,
  offline: `${OFFLINE_KEY}.offlinePause`,
  'read-only': `${OFFLINE_KEY}.readOnlyPause`,
  space: `${OFFLINE_KEY}.spacePause`,
  unavailable: `${OFFLINE_KEY}.unavailable`,
} as const;

const useOfflineRoomSnapshot = (roomId: string): OfflineRoomSnapshot => {
  const { offline } = useSyncEngine();
  const store = useMemo(
    () => ({
      listen: (onStoreChange: () => void) => offline.subscribe(roomId, onStoreChange),
      read: () => offline.getSnapshot(roomId),
    }),
    [offline, roomId]
  );
  return useSyncExternalStore(store.listen, store.read);
};

type ClearContentDialogProps = {
  onCancel: () => void;
  onConfirm: () => void;
  clearing: boolean;
  failed: boolean;
};

function ClearContentDialog({ onCancel, onConfirm, clearing, failed }: ClearContentDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const cancelLabel = t(`${OFFLINE_KEY}.cancel`);

  return (
    <ModalLayer
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      busy={clearing}
      onClose={onCancel}
    >
      <Dialog
        style={{
          inlineSize: 'min(26rem, calc(100vi - 2rem))',
          maxInlineSize: 'none',
          maxBlockSize: 'calc(100dvb - 2rem)',
          overflow: 'auto',
        }}
      >
        <Header size="500" className={SheetTitleBar}>
          <Text id={titleId} as="h2" size="H4" style={{ flexGrow: 1 }}>
            {t(`${OFFLINE_KEY}.clearTitle`)}
          </Text>
        </Header>
        <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
          <Text id={descriptionId} priority="400">
            {t(`${OFFLINE_KEY}.clearDescription`)}
          </Text>
          {failed && (
            <Text role="alert" style={{ color: color.Critical.Main }}>
              {t(`${OFFLINE_KEY}.clearFailed`)}
            </Text>
          )}
          <SheetActions layout="stacked">
            <KitButton
              tone="critical"
              fill="Solid"
              disabled={clearing}
              before={clearing ? <CriticalButtonSpinner size="100" /> : undefined}
              onClick={onConfirm}
            >
              {t(`${OFFLINE_KEY}.clearConfirm`)}
            </KitButton>
            <KitButton tone="neutral" disabled={clearing} onClick={onCancel}>
              {cancelLabel}
            </KitButton>
          </SheetActions>
        </Box>
      </Dialog>
    </ModalLayer>
  );
}

/** Where clearing the downloaded content stands; the dialog shows unless `closed`. */
type ClearPhase = 'closed' | 'confirming' | 'clearing' | 'failed';

/**
 * Offline copy of one room: what is saved and what is not, downloading the
 * whole room, keeping it offline, and clearing what was downloaded.
 */
export function OfflineRoomSettings({ roomId }: OfflineRoomSettingsProps) {
  const { offline, sessionId } = useSyncEngine();
  const search = useRecallSettings(sessionId);
  const { t } = useTranslation();
  const snapshot = useOfflineRoomSnapshot(roomId);
  const [clearPhase, setClearPhase] = useState<ClearPhase>('closed');
  const [pinFailed, setPinFailed] = useState(false);
  const [includeAllMedia, setIncludeAllMedia] = useState(false);

  const handlePinned = (pinned: boolean) => {
    setPinFailed(false);
    return offline.setPinned(roomId, pinned).catch(() => setPinFailed(true));
  };

  const handleClear = async () => {
    setClearPhase('clearing');
    try {
      await offline.clear(roomId);
    } catch {
      setClearPhase('failed');
      return;
    }
    setClearPhase('closed');
  };

  const pauseKey = PAUSE_MESSAGE_KEYS[snapshot.status as keyof typeof PAUSE_MESSAGE_KEYS];
  let progressKey:
    | 'featureUi.roomSettings.general.offline.checking'
    | 'featureUi.roomSettings.general.offline.downloading'
    | 'featureUi.roomSettings.general.offline.notSaved'
    | undefined;
  if (!snapshot.loaded) progressKey = 'featureUi.roomSettings.general.offline.checking';
  else if (snapshot.downloading && !pauseKey)
    progressKey = 'featureUi.roomSettings.general.offline.downloading';
  else if (snapshot.savedEvents === 0)
    progressKey = 'featureUi.roomSettings.general.offline.notSaved';
  const details: string[] = [];
  if (!snapshot.historyComplete)
    details.push(t('featureUi.roomSettings.general.offline.partialHistory'));
  if (snapshot.hasGap)
    details.push(t('featureUi.roomSettings.general.offline.inaccessibleHistory'));
  if (snapshot.undecryptedEvents > 0) {
    details.push(
      t('featureUi.roomSettings.general.offline.waitingForKeys', {
        count: snapshot.undecryptedEvents,
      })
    );
  }
  if (snapshot.unresolvedRelations > 0) {
    details.push(
      t('featureUi.roomSettings.general.offline.unresolvedRelations', {
        count: snapshot.unresolvedRelations,
      })
    );
  }
  if (snapshot.missingEssential > 0) {
    details.push(
      t('featureUi.roomSettings.general.offline.missingEssential', {
        count: snapshot.missingEssential,
      })
    );
  }
  if (snapshot.saved > 0 || snapshot.missing > 0) {
    details.push(
      t('featureUi.roomSettings.general.offline.attachments', {
        saved: snapshot.saved,
        missing: snapshot.missing,
      })
    );
  }

  return (
    <Box direction="Column" gap="300">
      <Box direction="Column" gap="100">
        <Text size="L400">{t('featureUi.roomSettings.general.offline.title')}</Text>
        {progressKey && <Text size="T200">{t(progressKey)}</Text>}
      </Box>
      {pauseKey && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          {t(pauseKey)}
        </Text>
      )}
      <Box direction="Column" gap="100">
        <Text size="T200">
          {t('featureUi.roomSettings.general.offline.historyEntries', {
            count: snapshot.savedEvents,
          })}
        </Text>
        <Text size="T200">
          {t('featureUi.roomSettings.general.offline.storageUsed', {
            size: formatBytes(snapshot.bytes),
          })}
        </Text>
        {details.map((detail) => (
          <Text key={detail} size="T200">
            {detail}
          </Text>
        ))}
      </Box>
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Text size="T300">{t('featureUi.roomSettings.general.offline.includeAllMedia')}</Text>
        <Switch
          aria-label={t('featureUi.roomSettings.general.offline.includeAllMedia')}
          checked={includeAllMedia}
          onChange={setIncludeAllMedia}
          disabled={snapshot.downloading}
        />
      </Box>
      <Box className={Actions} style={{ justifyContent: 'start' }}>
        {snapshot.downloading ? (
          <KitButton
            size="sm"
            before={<Spinner size="100" variant="Secondary" fill="Soft" />}
            onClick={() => offline.cancel(roomId)}
          >
            {t(`${OFFLINE_KEY}.cancelDownload`)}
          </KitButton>
        ) : (
          <KitButton
            size="sm"
            tone="primary"
            fill="Soft"
            onClick={() => offline.download(roomId, { includeAllMedia })}
          >
            {t(`${OFFLINE_KEY}.downloadEntireRoom`)}
          </KitButton>
        )}
        <KitButton
          tone="critical"
          fill="None"
          size="sm"
          onClick={() => setClearPhase('confirming')}
        >
          {t(`${OFFLINE_KEY}.clearDownloadedContent`)}
        </KitButton>
      </Box>
      {search.mode !== 'off' && snapshot.verificationGeneration && (
        <Box direction="Column" alignItems="Start" gap="100">
          <Text size="T200">{t('recall.verifyRoomDescription')}</Text>
          <KitButton
            size="sm"
            disabled={snapshot.downloading}
            onClick={() => offline.verifyHistory(roomId)}
          >
            {t('recall.verifyRoom')}
          </KitButton>
        </Box>
      )}
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Box direction="Column">
          <Text size="T300">{t('featureUi.roomSettings.general.offline.keepOffline')}</Text>
          <Text size="T200">
            {t('featureUi.roomSettings.general.offline.keepOfflineDescription')}
          </Text>
        </Box>
        <Switch
          aria-label={t('featureUi.roomSettings.general.offline.keepOffline')}
          checked={snapshot.pinned}
          onChange={(pinned) => void handlePinned(pinned)}
        />
      </Box>
      {pinFailed && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          {t('featureUi.roomSettings.general.offline.pinFailed')}
        </Text>
      )}
      {clearPhase === 'closed' ? null : (
        <ClearContentDialog
          clearing={clearPhase === 'clearing'}
          failed={clearPhase === 'failed'}
          onCancel={() => setClearPhase('closed')}
          onConfirm={() => void handleClear()}
        />
      )}
    </Box>
  );
}
