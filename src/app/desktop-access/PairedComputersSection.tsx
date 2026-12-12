import { useId, useRef, useState, type ComponentProps } from 'react';
import classNames from 'classnames';
import { Box, Button, Input, Text, color } from 'folds';
import { InsetField } from '../ui/DialogChrome.css';
import { useDesktopT } from './desktopAccessHelpers';
import {
  normalizeDesktopComputerLabel,
  type DesktopPairedComputer,
} from './desktopPairingProtocol';
import * as css from './desktopAccess.css';

const focusName = (input: HTMLInputElement | null) => input?.focus();
const ComputerAction = (props: ComponentProps<typeof Button>) => (
  <Button type="button" size="300" variant="Secondary" fill="Soft" {...props} />
);

export type PairedComputersSectionProps = {
  computers: DesktopPairedComputer[] | null;
  showEmpty?: boolean;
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
  const heading = `${id}-heading`;
  const hint = `${id}-hint`;
  const validationId = `${id}-validation`;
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
    <Box as="section" direction="Column" gap="200" aria-labelledby={heading}>
      <Text as="h3" size="H5" id={heading}>
        {dt('featureUi.desktopAccess.computers.title', 'Paired computers')}
      </Text>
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
          <ComputerAction disabled={disabled || retry.pending} onClick={retry.onRetry}>
            {dt('featureUi.desktopAccess.actions.tryAgain', 'Try again')}
          </ComputerAction>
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
            const removeButton = removeAction && (
              <ComputerAction
                variant="Critical"
                fill="None"
                disabled={removeAction === 'disconnect' ? disabled : rosterActionsDisabled}
                aria-describedby={removeAction === 'disconnect' ? nameId : `${nameId} ${hint}`}
                onClick={() => void onRemove(computer)}
              >
                {removeAction === 'disconnect'
                  ? dt('featureUi.desktopAccess.actions.disconnect', 'Disconnect')
                  : dt('featureUi.desktopAccess.computers.forget', 'Forget')}
              </ComputerAction>
            );
            return (
              <li key={ref} className={css.PermissionItem}>
                <Box direction="Column" gap="100" className={css.PairedComputerText}>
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
                        <Text as="bdi" key={value} size="T200" priority="300">
                          {value}
                        </Text>
                      ))}
                    </Box>
                  )}
                </Box>
                {edit?.ref === ref ? (
                  <Box
                    as="form"
                    direction="Column"
                    gap="200"
                    className={css.PairedComputerText}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (rosterActionsDisabled || editedLabel === undefined) return;
                      void onRename(computer, editedLabel).then((ok) => {
                        if (ok) closeEditor(ref);
                      });
                    }}
                  >
                    <Input
                      ref={focusName}
                      className={InsetField}
                      dir="auto"
                      size="300"
                      value={edit.value}
                      disabled={rosterActionsDisabled}
                      aria-label={dt('featureUi.desktopAccess.computers.name', 'Computer name')}
                      aria-invalid={editedLabel === undefined}
                      aria-describedby={
                        editedLabel === undefined ? `${nameId} ${validationId}` : nameId
                      }
                      onKeyDown={(event) => {
                        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        event.stopPropagation();
                        closeEditor(ref);
                      }}
                      onChange={(event) => setEdit({ ref, value: event.target.value })}
                    />
                    {editedLabel === undefined && (
                      <Text
                        id={validationId}
                        size="T200"
                        role="alert"
                        style={{ color: color.Critical.Main }}
                      >
                        {dt(
                          'featureUi.desktopAccess.computers.invalidName',
                          'Use printable characters only (up to 128 characters). Names cannot start with "pair:".'
                        )}
                      </Text>
                    )}
                    <Box gap="100" wrap="Wrap">
                      <ComputerAction
                        type="submit"
                        variant="Primary"
                        disabled={rosterActionsDisabled || editedLabel === undefined}
                      >
                        {dt('featureUi.desktopAccess.browserControl.save', 'Save')}
                      </ComputerAction>
                      <ComputerAction
                        fill="None"
                        disabled={disabled}
                        onClick={() => closeEditor(ref)}
                      >
                        {dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
                      </ComputerAction>
                      {removeAction === 'disconnect' && removeButton}
                    </Box>
                  </Box>
                ) : (
                  <Box gap="100" wrap="Wrap">
                    <ComputerAction
                      ref={(button: HTMLButtonElement | null) => {
                        if (button && restoreFocusTo.current === ref) {
                          restoreFocusTo.current = undefined;
                          button.focus();
                        }
                      }}
                      className={css.ComputerRename}
                      // A successful save restores focus here even while its roster read is pending.
                      aria-disabled={rosterActionsDisabled || undefined}
                      tabIndex={rosterActionsDisabled ? -1 : undefined}
                      aria-describedby={nameId}
                      onClick={() => {
                        if (!rosterActionsDisabled) setEdit({ ref, value: label ?? '' });
                      }}
                    >
                      {dt('featureUi.desktopAccess.computers.rename', 'Rename')}
                    </ComputerAction>
                    {removeButton}
                  </Box>
                )}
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
