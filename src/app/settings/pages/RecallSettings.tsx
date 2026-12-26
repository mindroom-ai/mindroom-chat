import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, color, Text } from 'folds';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isClientDeactivated, onClientDeactivate } from '../../matrix/client/closeClient';
import { useOpenIdBinding } from '../../computer/useAgentServers';
import { useRoomRoutingRevision } from '../../computer/useRoomMindroomServer';
import { directMindroomTransport } from '../../computer/mindroomTransport';
import { SettingsSection } from '../../ui/settings/SettingsSection';
import { SettingTile } from '../../ui/SettingTile';
import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { Select } from '../../ui/kit/Select';
import {
  rememberRecallProvider,
  retainedRecallProvider,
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
import { RecallProviderError, type RecallProvider } from '../../search/recallProvider';
import { ModeChoices } from './RecallSettings.css';

const MODES = ['off', 'keywords', 'meaning'] as const;

export function RecallSettings() {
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
    <SettingsSection>
      <SettingTile focusId="recall" title={t('recall.title')} description={t('recall.description')}>
        <Box
          wrap="Wrap"
          gap="200"
          className={ModeChoices}
          role="group"
          aria-label={t('recall.title')}
        >
          {MODES.map((mode) => {
            const pressed = settings.mode === mode;
            return (
              <KitButton
                key={mode}
                size="sm"
                tone={pressed ? 'primary' : 'neutral'}
                fill={pressed ? 'Soft' : 'None'}
                aria-pressed={pressed}
                onClick={() => {
                  if (mode === 'meaning') setSetup(true);
                  else {
                    setSetup(false);
                    change({ mode });
                  }
                }}
              >
                {t(`recall.${mode}`)}
              </KitButton>
            );
          })}
        </Box>
      </SettingTile>
      {setup && settings.mode !== 'meaning' && <Text size="T200">{t('recall.setupHint')}</Text>}
      {coverage && <Text size="T200">{t('recall.coverage', coverage)}</Text>}
      {status && <Text size="T200">{t('recall.semanticCoverage', { count: status.count })}</Text>}
      {providerState && (
        <Text size="T200" role="status">
          {t(`recall.${providerState}`)}
        </Text>
      )}
      {(failed || coverage?.limited || status?.cacheLimited) && (
        <Text size="T200" role={failed ? 'alert' : undefined}>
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
            !retainedRecallProvider(mx, settings.approval) && (
              <Text size="T200">{t('recall.keyExpired')}</Text>
            )}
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
      <SettingTile title={t('recall.download')} description={t('recall.downloadDescription')} />
    </SettingsSection>
  );
}

type SetupFailure = 'recall.setupDisabled' | 'recall.setupForbidden' | 'recall.setupFailed';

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
  const showRoomSelector = mindroom && (rooms.length > 0 || !!roomId);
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
  const [probeState, setProbeState] = useState<
    | { status: 'testing' }
    | { status: 'failed'; message: SetupFailure }
    | { status: 'checked'; approval: RecallApproval; provider: RecallProvider }
  >();
  const checked = probeState?.status === 'checked' ? probeState : undefined;
  const probe = useRef<AbortController>(undefined);
  const reset = () => {
    probe.current?.abort();
    setProbeState(undefined);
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
    setProbeState({ status: 'testing' });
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
        setProbeState({
          status: 'checked',
          provider,
          approval: custom
            ? { ...info, kind: 'custom', settings: { ...settings, endpoint: destination } }
            : { ...info, kind: 'mindroom', admissionRoomId: roomId || undefined },
        });
      }
    } catch (error) {
      if (!authorize()) return;
      let message: SetupFailure = 'recall.setupFailed';
      if (mindroom && error instanceof RecallProviderError) {
        if (error.httpStatus === 404) message = 'recall.setupDisabled';
        else if (error.httpStatus === 403) message = 'recall.setupForbidden';
      }
      setProbeState({ status: 'failed', message });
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
      {showRoomSelector && (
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
      <Box alignItems="Start">
        <KitButton
          size="sm"
          disabled={
            probeState?.status === 'testing' ||
            (choice !== 'custom' && (!mindroom || !roomAvailable))
          }
          onClick={() => {
            void test();
          }}
        >
          {t('recall.test')}
        </KitButton>
      </Box>
      {probeState?.status === 'failed' && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {t(
            showRoomSelector && probeState.message === 'recall.setupForbidden'
              ? 'recall.setupForbiddenWithRoom'
              : probeState.message
          )}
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
          <Box alignItems="Start">
            <KitButton
              size="sm"
              tone="primary"
              onClick={() => onApprove(checked.approval, checked.provider)}
            >
              {t('recall.approve')}
            </KitButton>
          </Box>
        </>
      )}
    </>
  );
}
