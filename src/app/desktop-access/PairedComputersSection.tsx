import { useId, useState, type ComponentProps } from 'react';
import classNames from 'classnames';
import { Box, Button, Input, Text } from 'folds';
import { InsetField } from '../ui/DialogChrome.css';
import { useDesktopT } from './desktopAccessHelpers';
import { DESKTOP_COMPUTER_LABEL_LIMIT, type DesktopPairedComputer } from './desktopPairingProtocol';
import * as css from './desktopAccess.css';

const focusName = (input: HTMLInputElement | null) => input?.focus();
const ComputerAction = (props: ComponentProps<typeof Button>) => (
  <Button type="button" size="300" variant="Secondary" fill="Soft" {...props} />
);

export function PairedComputersSection({
  computers,
  localDeviceId,
  disabled,
  onRename,
  onRemove,
}: {
  computers: DesktopPairedComputer[];
  localDeviceId?: string | null;
  disabled: boolean;
  onRename: (computer: DesktopPairedComputer, label: string | null) => Promise<boolean>;
  onRemove: (computer: DesktopPairedComputer) => void;
}) {
  const dt = useDesktopT();
  const id = useId();
  const heading = `${id}-heading`;
  const hint = `${id}-hint`;
  const [edit, setEdit] = useState<{ ref: string; value: string }>();
  return (
    <Box as="section" direction="Column" gap="200" aria-labelledby={heading}>
      <Text as="h3" size="H5" id={heading}>
        {dt('featureUi.desktopAccess.computers.title', 'Paired computers')}
      </Text>
      {computers.length === 0 ? (
        <Text size="T200" priority="300">
          {dt('featureUi.desktopAccess.computers.empty', 'No paired computers listed.')}
        </Text>
      ) : (
        // Keep list semantics in Safari VoiceOver when list-style is none.
        // eslint-disable-next-line jsx-a11y/no-redundant-roles
        <ul className={css.PairedComputersList} role="list">
          {computers.map((computer, index) => {
            const { pairing_ref: ref, label, hostname, device_id: deviceId } = computer;
            const name = label || hostname || deviceId;
            const details = [...new Set([hostname, deviceId])].filter(
              (value) => value && value !== name
            );
            const nameId = `${id}-name-${index}`;
            const isLocal = deviceId === localDeviceId;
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
                      if (disabled || edit.value.length > DESKTOP_COMPUTER_LABEL_LIMIT) return;
                      void onRename(computer, edit.value.trim() || null).then((ok) => {
                        if (ok) setEdit(undefined);
                      });
                    }}
                  >
                    <Input
                      ref={focusName}
                      className={InsetField}
                      dir="auto"
                      size="300"
                      value={edit.value}
                      maxLength={DESKTOP_COMPUTER_LABEL_LIMIT}
                      disabled={disabled}
                      aria-label={dt('featureUi.desktopAccess.computers.name', 'Computer name')}
                      aria-describedby={nameId}
                      onChange={(event) => setEdit({ ref, value: event.target.value })}
                    />
                    <Box gap="100" wrap="Wrap">
                      <ComputerAction
                        type="submit"
                        variant="Primary"
                        disabled={disabled || edit.value.length > DESKTOP_COMPUTER_LABEL_LIMIT}
                      >
                        {dt('featureUi.desktopAccess.browserControl.save', 'Save')}
                      </ComputerAction>
                      <ComputerAction
                        fill="None"
                        disabled={disabled}
                        onClick={() => setEdit(undefined)}
                      >
                        {dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
                      </ComputerAction>
                    </Box>
                  </Box>
                ) : (
                  <Box gap="100" wrap="Wrap">
                    <ComputerAction
                      disabled={disabled}
                      aria-describedby={nameId}
                      onClick={() => setEdit({ ref, value: label ?? '' })}
                    >
                      {dt('featureUi.desktopAccess.computers.rename', 'Rename')}
                    </ComputerAction>
                    <ComputerAction
                      variant="Critical"
                      fill="None"
                      disabled={disabled}
                      aria-describedby={isLocal ? nameId : `${nameId} ${hint}`}
                      onClick={() => onRemove(computer)}
                    >
                      {isLocal
                        ? dt('featureUi.desktopAccess.actions.disconnect', 'Disconnect')
                        : dt('featureUi.desktopAccess.computers.forget', 'Forget')}
                    </ComputerAction>
                  </Box>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {computers.some((computer) => computer.device_id !== localDeviceId) && (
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
