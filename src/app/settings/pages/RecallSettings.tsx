import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Text } from 'folds';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isClientDeactivated, onClientDeactivate } from '../../matrix/client/closeClient';
import { useOpenIdBinding } from '../../computer/useAgentServers';
import { useRoomRoutingRevision } from '../../computer/useRoomMindroomServer';
import { directMindroomTransport } from '../../computer/mindroomTransport';
import { SequenceCard } from '../../ui/SequenceCard';
import { SettingTile } from '../../ui/SettingTile';
import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { Select } from '../../ui/kit/Select';
import * as segmented from '../../ui/styles/Segmented.css';
import {
  rememberRecallProvider,
  useRecallOrigins,
  useRecallRuntime,
} from '../../search/RecallFeature';
import { customRecallCandidate, type CustomRecallSettings } from '../../search/recallDirect';
import { inspectRecallServer, recallRoomAdmission } from '../../search/recallServer';
import {
  recallSessionId,
  setRecallSettings,
  useRecallSettings,
  type RecallApproval,
  type RecallSettingsValue,
} from '../../search/recallSettings';
import type { RecallProvider } from '../../search/recallProvider';
import { SelectPrefetchScope } from './PrefetchSettings';

const MODE_LABELS = {
  off: 'recall.off',
  keywords: 'recall.keywords',
  meaning: 'recall.meaning',
} as const;
const MODES = ['off', 'keywords', 'meaning'] as const;

export function RecallSettings({ className }: { className?: string }) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const session = recallSessionId(mx);
  const settings = useRecallSettings(session);
  const { runtime } = useRecallRuntime(mx);
  const [setup, setSetup] = useState(false);
  const [failed, setFailed] = useState(false);
  const coverage = runtime?.history.coverage();
  const status = runtime?.meaning?.status();
  const providerState = settings.mode === 'keywords' && settings.review ? 'changed' : status?.state;
  const change = (next: RecallSettingsValue) => {
    if (!session || isClientDeactivated(mx)) return false;
    try {
      setRecallSettings(session, next);
      setFailed(false);
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  };
  return (
    <SequenceCard className={className} variant="SurfaceVariant" direction="Column" gap="400">
      <SettingTile focusId="recall" title={t('recall.title')} description={t('recall.description')}>
        <div
          className={segmented.Segments}
          role="group"
          aria-label={t('recall.title')}
          style={{ flexWrap: 'wrap' }}
        >
          {MODES.map((mode) => (
            <KitButton
              key={mode}
              size="sm"
              fill="None"
              className={segmented.Segment}
              aria-pressed={settings.mode === mode}
              onClick={() => {
                if (mode === 'meaning') setSetup(true);
                else {
                  setSetup(false);
                  change({ mode });
                }
              }}
            >
              {t(MODE_LABELS[mode])}
            </KitButton>
          ))}
        </div>
      </SettingTile>
      {coverage && <Text size="T200">{t('recall.coverage', coverage)}</Text>}
      {status && <Text size="T200">{t('recall.semanticCoverage', { count: status.count })}</Text>}
      {providerState && (
        <Text size="T200" role="status">
          {t(`recall.${providerState}`)}
        </Text>
      )}
      {failed && (
        <Text size="T200" role="alert">
          {t('recall.limited')}
        </Text>
      )}
      {settings.mode === 'meaning' && (
        <>
          <Text size="T200" dir="auto">
            {t('recall.approved', {
              destination: settings.approval.destination,
              model: settings.approval.model,
            })}
          </Text>
          {settings.approval.kind === 'custom' &&
            settings.approval.settings.needsKey &&
            !status?.ready && <Text size="T200">{t('recall.keyExpired')}</Text>}
        </>
      )}
      {setup && (
        <ProviderSetup
          approval={settings.mode === 'meaning' ? settings.approval : undefined}
          onApprove={(approval, provider) => {
            rememberRecallProvider(mx, approval, provider);
            if (change({ mode: 'meaning', approval })) setSetup(false);
          }}
        />
      )}
      <SettingTile
        title={t('recall.download')}
        description={t('recall.downloadDescription')}
        after={<SelectPrefetchScope />}
        wrapAfter
      />
    </SequenceCard>
  );
}

function ProviderSetup({
  approval,
  onApprove,
}: {
  approval?: RecallApproval;
  onApprove: (approval: RecallApproval, provider: RecallProvider) => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const { origins, pending } = useRecallOrigins();
  const [choice, setChoice] = useState(
    approval?.kind === 'mindroom' ? approval.destination : 'custom'
  );
  const [roomId, setRoomId] = useState(
    approval?.kind === 'mindroom' ? (approval.admissionRoomId ?? '') : ''
  );
  const mindroom = choice !== 'custom' && origins.includes(choice);
  const bound = useOpenIdBinding(mindroom);
  useRoomRoutingRevision(mx, mindroom);
  const rooms =
    mindroom && bound === true
      ? mx.getRooms().filter((room) => recallRoomAdmission(mx, choice, room.roomId).current())
      : [];
  const admission = roomId ? recallRoomAdmission(mx, choice, roomId) : undefined;
  const roomAvailable = !roomId || (bound === true && admission?.current() === true);
  const [draft, setDraft] = useState<CustomRecallSettings>(
    approval?.kind === 'custom'
      ? approval.settings
      : {
          endpoint: '',
          model: '',
          queryPrefix: '',
          documentPrefix: '',
        }
  );
  const [key, setKey] = useState('');
  const [status, setStatus] = useState<'testing' | 'failed'>();
  const [checked, setChecked] = useState<{ approval: RecallApproval; provider: RecallProvider }>();
  const probe = useRef<AbortController>(undefined);
  const reset = () => {
    probe.current?.abort();
    setStatus(undefined);
    setChecked(undefined);
  };
  useEffect(() => {
    const stop = () => probe.current?.abort();
    const unlisten = onClientDeactivate(mx, stop);
    return () => {
      unlisten();
      stop();
    };
  }, [mx]);
  const test = async () => {
    reset();
    const controller = new AbortController();
    probe.current = controller;
    const { signal } = controller;
    const authorize = () => !signal.aborted && !isClientDeactivated(mx);
    setStatus('testing');
    try {
      const custom = choice === 'custom';
      const route = mindroom && roomAvailable ? directMindroomTransport(mx, choice) : undefined;
      const settings = { ...draft, needsKey: !!key };
      const candidate = custom
        ? customRecallCandidate(settings, key)
        : route
          ? await inspectRecallServer(route, choice, signal, authorize, admission)
          : undefined;
      if (!candidate) throw new Error('Provider not available');
      const provider = await candidate.probe(signal, authorize);
      const { destination, model, tags, signature, dimensions, provider: name } = provider;
      const info = { destination, model, tags, signature, dimensions, provider: name };
      if (authorize()) {
        setStatus(undefined);
        setChecked({
          provider,
          approval: custom
            ? { ...info, kind: 'custom', settings: { ...settings, endpoint: destination } }
            : { ...info, kind: 'mindroom', admissionRoomId: roomId || undefined },
        });
      }
    } catch {
      if (authorize()) setStatus('failed');
    }
  };
  const fields = [
    ['endpoint', 'recall.endpoint'],
    ['model', 'recall.model'],
    ['queryPrefix', 'recall.queryPrefix'],
    ['documentPrefix', 'recall.documentPrefix'],
  ] as const;
  return (
    <>
      <Box direction="Column" gap="100">
        <Text size="L400">{t('recall.provider')}</Text>
        <Select
          ariaLabel={t('recall.provider')}
          value={choice}
          options={[
            ...origins.map((origin) => ({ value: origin, label: origin })),
            { value: 'custom', label: t('recall.custom') },
          ]}
          onChange={(value) => {
            reset();
            setKey('');
            setRoomId('');
            setChoice(value);
          }}
        />
      </Box>
      {pending && <Text size="T200">{t('recall.looking')}</Text>}
      {mindroom && (rooms.length > 0 || roomId) && (
        <Box direction="Column" gap="100">
          <Text size="L400">{t('recall.admissionRoom')}</Text>
          <Text size="T200">{t('recall.admissionDescription')}</Text>
          <Select
            ariaLabel={t('recall.admissionRoom')}
            value={roomAvailable ? roomId || 'instance' : undefined}
            placeholder={
              roomAvailable ? t('recall.instanceAccess') : t('recall.admissionUnavailable')
            }
            options={[
              { value: 'instance', label: t('recall.instanceAccess') },
              ...rooms.map(({ roomId: value, name: label }) => ({ value, label })),
            ]}
            onChange={(value) => {
              reset();
              setRoomId(value === 'instance' ? '' : value);
            }}
          />
        </Box>
      )}
      {choice === 'custom' && (
        <>
          {fields.map(([field, label]) => (
            <TextField
              key={field}
              label={t(label)}
              value={draft[field]}
              onChange={(event) => {
                reset();
                if (field === 'endpoint') setKey('');
                const value = event.currentTarget.value;
                setDraft((before) => ({ ...before, [field]: value }));
              }}
            />
          ))}
          <TextField
            label={t('recall.dimensions')}
            type="number"
            min={1}
            max={8192}
            value={draft.dimensions ?? ''}
            onChange={(event) => {
              reset();
              const value = event.currentTarget.value;
              setDraft((before) => ({ ...before, dimensions: value ? Number(value) : undefined }));
            }}
          />
          <TextField
            label={t('recall.key')}
            type="password"
            autoComplete="off"
            value={key}
            onChange={(event) => {
              reset();
              setKey(event.currentTarget.value);
            }}
          />
        </>
      )}
      <Text size="T200">{t('recall.disclosure')}</Text>
      <KitButton
        size="sm"
        disabled={status === 'testing' || (choice !== 'custom' && (!mindroom || !roomAvailable))}
        onClick={() => {
          void test();
        }}
      >
        {t('recall.test')}
      </KitButton>
      {status === 'failed' && (
        <Text role="status" size="T200">
          {t('recall.unavailable')}
        </Text>
      )}
      {checked && (checked.approval.kind === 'custom' || (mindroom && roomAvailable)) && (
        <>
          <Text size="T200" dir="auto" role="status">
            {t('recall.review', {
              destination: checked.approval.destination,
              model: checked.approval.model,
              provider: checked.approval.provider,
              tags: checked.approval.tags.join(', ') || t('recall.noTags'),
            })}
          </Text>
          <KitButton
            size="sm"
            tone="primary"
            onClick={() => onApprove(checked.approval, checked.provider)}
          >
            {t('recall.approve')}
          </KitButton>
        </>
      )}
    </>
  );
}
