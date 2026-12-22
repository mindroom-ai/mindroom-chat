import classNames from 'classnames';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import type { MatrixClient } from 'matrix-js-sdk';
import { copyToClipboard } from '../lib/dom';
import { errorMessage } from '../lib/errorMessage';
import {
  MAC_APP_BREW_COMMAND,
  useMacAppDownloadUrl,
  usePublicMacAppDownload,
} from '../native/macApp';
import { CopyIcon } from '../rich-text/code/CodeBlockIcons';
import { InlineCode } from '../rich-text/promptText.css';
import { Button as kitButton } from '../ui/kit/Button.css';
import { IconButton } from '../ui/glass/GlassPrimitives';
import { relayPairToMac, useRegisteredMacDevices, type RelayPairState } from './browserPairRelay';
import { useDesktopT, type RoomMindroomAgent } from './desktopAccessHelpers';
import { MacAccessChoices } from './MacAccessChoices';
import {
  MacAccessButton,
  MacAccessNotice,
  MacAccessPanel,
  MacAccessProgress,
  VerificationCode,
} from './MacAccessPanel';
import type { MacDeviceEntry } from './desktopPairingProtocol';
import { PairedComputersSection, type PairedComputersSectionProps } from './PairedComputersSection';
import * as css from './desktopAccess.css';

type BrowserPairSectionProps = {
  intro?: ReactNode;
  mx: MatrixClient;
  agent: RoomMindroomAgent;
  requireShared?: true;
  roster?: PairedComputersSectionProps;
  rosterBusy?: boolean;
  rosterError?: string | null;
  onPaired?: () => void;
  onRelayTargetChange: (agent: RoomMindroomAgent | undefined) => void;
  onClose: () => void;
};

type BrowserPairState =
  RelayPairState | { phase: 'paired'; deviceId: string; multiComputer: boolean };

const revealRelayProgress = (node: HTMLDivElement | null) =>
  node?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });

/** Browser-to-Mac pairing relay (with 6-digit SAS verification) or Mac app download prompt. */
export function BrowserPairSection({
  intro,
  mx,
  agent,
  requireShared,
  roster,
  rosterBusy,
  rosterError,
  onPaired,
  onRelayTargetChange,
  onClose,
}: BrowserPairSectionProps) {
  const dt = useDesktopT();
  const macDevices = useRegisteredMacDevices(mx);
  const downloadUrl = useMacAppDownloadUrl(macDevices.length === 0);
  const publicApp = usePublicMacAppDownload();

  const [selectedDeviceId, setSelectedDeviceId] = useState<string>();
  const [relayMac, setRelayMac] = useState<MacDeviceEntry>();
  const [relayState, setRelayState] = useState<BrowserPairState | null>(null);
  // The relay targets Chat devices, but the agent roster tracks separate helper devices.
  const [pairedMacs, setPairedMacs] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>();
  const abortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    []
  );

  const selectedMac =
    relayMac ?? macDevices.find((device) => device.device_id === selectedDeviceId) ?? macDevices[0];

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    onClose();
  };

  const resetRelay = () => {
    setRelayMac(undefined);
    setRelayState(null);
    onRelayTargetChange(undefined);
  };

  const nextMac = macDevices.find((mac) => !pairedMacs.has(mac.device_id));
  const pairAnotherMac = () => {
    if (!nextMac) return;
    setSelectedDeviceId(nextMac.device_id);
    resetRelay();
  };

  const handleSendToMac = async () => {
    if (!selectedMac) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    onRelayTargetChange(agent);
    setRelayMac(selectedMac);
    setError(null);
    setRelayState({ phase: 'requesting_offer' });
    try {
      const { deviceId, multiComputer } = await relayPairToMac(
        mx,
        selectedMac,
        agent.userId,
        agent.agentName,
        setRelayState,
        controller.signal,
        requireShared
      );
      if (controller.signal.aborted) return;
      setPairedMacs((current) => new Map(current).set(selectedMac.device_id, deviceId));
      setRelayState({ phase: 'paired', deviceId, multiComputer });
      onPaired?.();
    } catch (cause) {
      if (controller.signal.aborted) return;
      resetRelay();
      setError(errorMessage(cause));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const rosterView = roster && (
    <PairedComputersSection
      {...roster}
      showEmpty={false}
      disabled={roster.disabled || (relayState !== null && relayState.phase !== 'paired')}
      onRemove={async (computer) => {
        const removed = await roster.onRemove(computer);
        if (!removed) return false;
        const userId = mx.getUserId();
        if (computer.device_user_id === userId) {
          setPairedMacs(
            (current) => new Map([...current].filter(([, id]) => id !== computer.device_id))
          );
          if (relayState?.phase === 'paired' && relayState.deviceId === computer.device_id)
            resetRelay();
        }
        return true;
      }}
    />
  );
  const failures = [error, rosterError].map(
    (message, index) =>
      message && (
        <MacAccessNotice key={index} tone="critical">
          {message}
        </MacAccessNotice>
      )
  );

  if (!selectedMac) {
    return (
      <MacAccessPanel
        footer={
          <>
            <a
              href={downloadUrl}
              target="_blank"
              rel="noreferrer noopener"
              className={classNames(
                kitButton({ tone: 'primary', fill: 'Solid', size: 'md' }),
                css.DownloadAction
              )}
            >
              <Icon size="100" src={Icons.Download} aria-hidden />
              {dt(
                'featureUi.desktopAccess.browser.downloadMacApp',
                'Download MindRoom Chat for Mac'
              )}
            </a>
            <MacAccessButton fill="None" onClick={onClose}>
              {dt('featureUi.desktopAccess.actions.close', 'Close')}
            </MacAccessButton>
          </>
        }
      >
        {intro}
        <Text size="T300">
          {dt(
            'featureUi.desktopAccess.browser.noMacDescription',
            'To give {{agent}} access to your Mac, sign in with this account in MindRoom Chat for Mac.',
            { agent: agent.displayName }
          )}
        </Text>
        {publicApp && (
          <Box direction="Column" gap="100" alignItems="Start">
            <Text size="T200" priority="300">
              {dt('featureUi.desktopAccess.browser.brewHint', 'Or install with Homebrew:')}
            </Text>
            <div className={css.BrewCommandRow}>
              <code className={InlineCode} dir="ltr" style={{ whiteSpace: 'normal' }}>
                {MAC_APP_BREW_COMMAND}
              </code>
              <IconButton
                type="button"
                size="300"
                radii="Pill"
                aria-label={dt('featureUi.desktopAccess.browser.copyCommand', 'Copy command')}
                onClick={() => {
                  setCopied(undefined);
                  void copyToClipboard(MAC_APP_BREW_COMMAND).then(setCopied);
                }}
              >
                {copied ? <Icon size="100" src={Icons.Check} /> : <CopyIcon />}
              </IconButton>
            </div>
            <Text as="span" size="T200" aria-live="polite">
              {copied === undefined
                ? ''
                : copied
                  ? dt('featureUi.desktopAccess.browser.copied', 'Copied')
                  : dt('featureUi.desktopAccess.browser.copyFailed', 'Copy failed')}
            </Text>
          </Box>
        )}
        {rosterView}
        {failures}
      </MacAccessPanel>
    );
  }

  const mac = selectedMac.label;
  const chooseMacLabel = dt('featureUi.desktopAccess.browser.selectMac', 'Choose a Mac');
  return (
    <MacAccessPanel
      footer={
        relayState?.phase === 'paired' ? (
          <>
            <MacAccessButton tone="primary" onClick={onClose}>
              {dt('featureUi.desktopAccess.actions.done', 'Done')}
            </MacAccessButton>
            {relayState.multiComputer && nextMac && (
              <MacAccessButton disabled={rosterBusy} onClick={pairAnotherMac}>
                {dt('featureUi.desktopAccess.computers.pairAnother', 'Pair another Mac')}
              </MacAccessButton>
            )}
          </>
        ) : (
          <>
            {relayState === null && (
              <MacAccessButton
                tone="primary"
                disabled={rosterBusy}
                onClick={() => void handleSendToMac()}
              >
                {dt('featureUi.desktopAccess.browser.sendToMac', 'Send to {{mac}}', { mac })}
              </MacAccessButton>
            )}
            <MacAccessButton fill="None" onClick={handleCancel}>
              {dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
            </MacAccessButton>
          </>
        )
      }
    >
      {intro}
      <Box direction="Column" gap="100">
        {relayState === null && macDevices.length > 1 ? (
          <>
            <Text size="T300">{chooseMacLabel}</Text>
            <MacAccessChoices
              label={chooseMacLabel}
              value={selectedMac.device_id}
              options={macDevices.map(({ device_id: value, label }) => ({ value, label }))}
              onChange={setSelectedDeviceId}
            />
          </>
        ) : null}
        <Text size="T200" priority="300" className={css.WrapText}>
          {dt('featureUi.desktopAccess.browser.sessionId', 'Session ID')}
          {': '}
          <bdi dir="ltr">{selectedMac.device_id}</bdi>
        </Text>
      </Box>
      {relayState === null && (
        <Text size="T300">
          {dt(
            'featureUi.desktopAccess.browser.relayDescription',
            'Send a pairing request to {{mac}}. You will confirm the 6-digit code and choose Full Access or limits on your Mac.',
            { mac }
          )}
        </Text>
      )}
      {relayState?.phase === 'requesting_offer' && (
        <div ref={revealRelayProgress}>
          <MacAccessProgress>
            {dt('featureUi.desktopAccess.steps.requestingOffer', 'Contacting {{agent}}...', {
              agent: agent.displayName,
            })}
          </MacAccessProgress>
        </div>
      )}
      {relayState?.phase === 'awaiting_mac' && (
        <Box ref={revealRelayProgress} direction="Column" gap="200">
          <VerificationCode code={relayState.sasCode} testId="desktop-sas-code" />
          <Text size="T300">
            {dt(
              'featureUi.desktopAccess.browser.confirmOnMac',
              'Confirm this code on {{mac}} to approve access.',
              { mac }
            )}
          </Text>
          <MacAccessProgress>
            {dt(
              'featureUi.desktopAccess.browser.waitingOnMac',
              'Waiting for confirmation on {{mac}}...',
              { mac }
            )}
          </MacAccessProgress>
        </Box>
      )}
      {relayState?.phase === 'confirming' && (
        <MacAccessProgress>
          {dt('featureUi.desktopAccess.steps.confirming', 'Confirming pairing...')}
        </MacAccessProgress>
      )}
      {relayState?.phase === 'paired' && (
        <MacAccessNotice tone="success" alert={false}>
          {dt('featureUi.desktopAccess.browser.paired', '{{agent}} is now paired with {{mac}}.', {
            agent: agent.displayName,
            mac,
          })}
        </MacAccessNotice>
      )}
      {rosterView}
      {failures}
    </MacAccessPanel>
  );
}
