import { useId, useRef, useState } from 'react';
import classNames from 'classnames';
import { Box, Text, color } from 'folds';
import { isComposingKey } from '../lib/keyboard';
import { SheetRow, SheetRowActionIdle } from '../ui/DialogChrome.css';
import { SectionLabel, SheetActions } from '../ui/kit/PropertyList';
import { TextField } from '../ui/kit/TextField';
import { MacAccessButton } from './MacAccessPanel';
import { useDesktopT } from './desktopAccessHelpers';
import {
  normalizeDesktopComputerLabel,
  type DesktopPairedComputer,
} from './desktopPairingProtocol';
import * as css from './desktopAccess.css';

const focusName = (input: HTMLInputElement | null) => input?.focus({ preventScroll: true });
const revealEditor = (editor: HTMLDivElement | null) =>
  editor?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
export type PairedComputersSectionProps = {
  computers: DesktopPairedComputer[] | null;
  showEmpty?: boolean;
  manage?: boolean;
  retry?: { onRetry: () => void; pending: boolean; error: boolean };
  localPairingRef?: string;
  disabled: boolean;
  remoteDisabled?: boolean;
  removeActionFor: (computer: DesktopPairedComputer) => 'disconnect' | 'forget' | undefined;
  onRename: (computer: DesktopPairedComputer, label: string | null) => Promise<boolean>;
  onRemove: (computer: DesktopPairedComputer) => Promise<boolean>;
};

export function PairedComputersSection({
  computers,
  showEmpty = true,
  manage = false,
  retry,
  localPairingRef,
  disabled,
  remoteDisabled,
  removeActionFor,
  onRename,
  onRemove,
}: PairedComputersSectionProps) {
  const dt = useDesktopT();
  const id = useId();
  const heading = dt('featureUi.desktopAccess.computers.title', 'Paired computers');
  const hint = `${id}-hint`;
  const [edit, setEdit] = useState<{ ref: string; value: string }>();
  const restoreFocusTo = useRef<string | undefined>(undefined);
  const closeEditor = (ref: string) => {
    restoreFocusTo.current = ref;
    setEdit(undefined);
  };
  const editedLabel = normalizeDesktopComputerLabel(edit?.value ?? null);
  const rosterActionsDisabled = disabled || remoteDisabled;
  const rows = computers ?? [];
  if (rows.length === 0 && !retry && (!showEmpty || !computers)) return null;
  return (
    <Box
      as="section"
      direction="Column"
      gap={manage ? '100' : '200'}
      className={manage ? css.ManageRoster : undefined}
      aria-label={heading}
    >
      <SectionLabel>{heading}</SectionLabel>
      {retry && (
        <Box alignItems="Center" gap="200" wrap="Wrap">
          <Text
            size="T200"
            role={retry.error ? 'alert' : undefined}
            priority={retry.error ? undefined : '300'}
            style={retry.error ? { color: color.Critical.Main } : undefined}
          >
            {retry.error
              ? dt(
                  'featureUi.desktopAccess.computers.loadFailed',
                  'Could not load paired computers.'
                )
              : dt(
                  'featureUi.desktopAccess.computers.noResponse',
                  'No response from the agent about paired computers.'
                )}
          </Text>
          <MacAccessButton disabled={disabled || retry.pending} onClick={retry.onRetry}>
            {dt('featureUi.desktopAccess.actions.tryAgain', 'Try again')}
          </MacAccessButton>
        </Box>
      )}
      {rows.length === 0 ? (
        !retry && (
          <Text size="T200" priority="300">
            {dt('featureUi.desktopAccess.computers.empty', 'No paired computers listed.')}
          </Text>
        )
      ) : (
        // Keep list semantics in Safari VoiceOver when list-style is none.
        // eslint-disable-next-line jsx-a11y/no-redundant-roles
        <ul className={css.PairedComputersList} role="list">
          {rows.map((computer, index) => {
            const { pairing_ref: ref, label, hostname, device_id: deviceId } = computer;
            const name = label || hostname || deviceId;
            const details = [...new Set([hostname, deviceId])].filter(
              (value) => value && value !== name
            );
            const nameId = `${id}-name-${index}`;
            const isLocal = ref === localPairingRef;
            const removeAction = removeActionFor(computer);
            const save = () => {
              if (rosterActionsDisabled || editedLabel === undefined) return;
              void onRename(computer, editedLabel).then((ok) => {
                if (ok) closeEditor(ref);
              });
            };
            const removeButton = removeAction && (
              <MacAccessButton
                size="sm"
                tone="critical"
                fill="None"
                disabled={removeAction === 'disconnect' ? disabled : rosterActionsDisabled}
                aria-describedby={removeAction === 'disconnect' ? nameId : `${nameId} ${hint}`}
                onClick={() => void onRemove(computer)}
              >
                {removeAction === 'disconnect'
                  ? dt('featureUi.desktopAccess.actions.disconnect', 'Disconnect')
                  : dt('featureUi.desktopAccess.computers.forget', 'Forget')}
              </MacAccessButton>
            );
            return (
              <li
                key={ref}
                className={classNames(css.Row, SheetRow, manage && css.ManageComputerRow)}
              >
                <Box direction="Column" gap="100" className={css.RowText}>
                  <Box alignItems="Center" gap="200" wrap="Wrap">
                    <Text size="T300" id={nameId} dir="auto">
                      {name}
                    </Text>
                    {isLocal && (
                      <Text
                        as="span"
                        size="T200"
                        className={classNames(css.StatusPill, css.StatusPillTone.neutral)}
                      >
                        {dt('featureUi.desktopAccess.computers.thisMac', 'This Mac')}
                      </Text>
                    )}
                  </Box>
                  {details.length > 0 && (
                    <Box gap="200" wrap="Wrap">
                      {details.map((value) => (
                        <Text
                          as="bdi"
                          key={value}
                          size="T200"
                          priority="300"
                          className={manage && value === deviceId ? css.MonospaceText : undefined}
                        >
                          {value}
                        </Text>
                      ))}
                    </Box>
                  )}
                </Box>
                {edit?.ref === ref ? (
                  <Box ref={revealEditor} direction="Column" gap="200" className={css.EditComputer}>
                    <TextField
                      ref={focusName}
                      dir="auto"
                      value={edit.value}
                      disabled={rosterActionsDisabled}
                      label={dt('featureUi.desktopAccess.computers.name', 'Computer name')}
                      aria-describedby={nameId}
                      error={
                        editedLabel === undefined &&
                        dt(
                          'featureUi.desktopAccess.computers.invalidName',
                          'Use printable characters only (up to 128 characters). Names cannot start with "pair:".'
                        )
                      }
                      onKeyDown={(event) => {
                        if (event.defaultPrevented || isComposingKey(event)) return;
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          save();
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          closeEditor(ref);
                        }
                      }}
                      onChange={(event) => setEdit({ ref, value: event.target.value })}
                    />
                    <SheetActions>
                      <MacAccessButton
                        size="sm"
                        tone="primary"
                        disabled={rosterActionsDisabled || editedLabel === undefined}
                        onClick={save}
                      >
                        {dt('featureUi.desktopAccess.browserControl.save', 'Save')}
                      </MacAccessButton>
                      <MacAccessButton
                        size="sm"
                        fill="None"
                        disabled={disabled}
                        onClick={() => closeEditor(ref)}
                      >
                        {dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
                      </MacAccessButton>
                    </SheetActions>
                  </Box>
                ) : (
                  <SheetActions>
                    <MacAccessButton
                      size="sm"
                      ref={(button: HTMLButtonElement | null) => {
                        if (button && restoreFocusTo.current === ref) {
                          restoreFocusTo.current = undefined;
                          button.focus();
                        }
                      }}
                      className={classNames(css.ComputerRename, manage && SheetRowActionIdle)}
                      // A successful save restores focus here even while its roster read is pending.
                      aria-disabled={rosterActionsDisabled || undefined}
                      tabIndex={rosterActionsDisabled ? -1 : undefined}
                      aria-describedby={nameId}
                      onClick={() => {
                        if (!rosterActionsDisabled) setEdit({ ref, value: label ?? '' });
                      }}
                    >
                      {dt('featureUi.desktopAccess.computers.rename', 'Rename')}
                    </MacAccessButton>
                    {removeButton}
                  </SheetActions>
                )}
                {edit?.ref === ref && removeAction === 'disconnect' && removeButton}
              </li>
            );
          })}
        </ul>
      )}
      {rows.some((computer) => removeActionFor(computer) === 'forget') && (
        <Text size="T200" priority="300" id={hint}>
          {dt(
            'featureUi.desktopAccess.computers.forgetHint',
            'Forgetting a computer removes it from this agent’s paired list without changing settings on that computer.'
          )}
        </Text>
      )}
    </Box>
  );
}
