import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isClientDeactivated, onClientDeactivate } from '../../matrix/client/closeClient';
import { directMindroomTransport } from '../../computer/mindroomTransport';
import { SequenceCard } from '../../ui/SequenceCard';
import { SettingTile } from '../../ui/SettingTile';
import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { NativeSelect } from '../../ui/kit/NativeSelect';
import * as segmented from '../../ui/styles/Segmented.css';
import {
  rememberRecallProvider,
  useRecallOrigins,
  useRecallRuntime,
} from '../../search/RecallFeature';
import { customRecallCandidate, type CustomRecallSettings } from '../../search/recallDirect';
import { inspectRecallServer } from '../../search/recallServer';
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
      {coverage && (
        <Text size="T200">
          {t('recall.coverage', { ...coverage, embedded: status?.count ?? 0 })}
        </Text>
      )}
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
      const route =
        !custom && origins.includes(choice) ? directMindroomTransport(mx, choice) : undefined;
      const settings = { ...draft, needsKey: !!key };
      const candidate = custom
        ? customRecallCandidate(settings, key)
        : route
          ? await inspectRecallServer(route, choice, signal, authorize)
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
            : { ...info, kind: 'mindroom' },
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
      <NativeSelect
        label={t('recall.provider')}
        value={choice}
        onChange={(event) => {
          reset();
          setKey('');
          setChoice(event.currentTarget.value);
        }}
      >
        {origins.map((origin) => (
          <option key={origin} value={origin}>
            {origin}
          </option>
        ))}
        <option value="custom">{t('recall.custom')}</option>
      </NativeSelect>
      {pending && <Text size="T200">{t('recall.looking')}</Text>}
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
        disabled={status === 'testing'}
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
      {checked && (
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
