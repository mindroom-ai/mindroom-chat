import { type CSSProperties, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Input, Text } from 'folds';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { TextField } from '../../ui/kit/TextField';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isSecretPasswordLongEnough } from './secretPassword';

// Out of sight but laid out: password managers skip a field with `display: none`.
const UNSEEN: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  border: 0,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
};

type NewRecoveryPasswordFieldsProps = { disabled: boolean };

function RecoveryPasswordField({
  label,
  name,
  disabled,
}: NewRecoveryPasswordFieldsProps & { label: string; name: string }) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  return (
    <TextField
      label={label}
      name={name}
      type={visible ? 'text' : 'password'}
      autoComplete="new-password"
      disabled={disabled}
      after={
        // Keep the toggle tabbable during submission so SecurityOverlay's focus trap can resume.
        <IconButton
          type="button"
          size="300"
          radii="300"
          aria-label={visible ? t('sharedUi.passwordInput.hide') : t('sharedUi.passwordInput.show')}
          aria-pressed={visible}
          onClick={() => setVisible((current) => !current)}
        >
          <Icon size="100" src={visible ? Icons.EyeBlind : Icons.Eye} aria-hidden />
        </IconButton>
      }
    />
  );
}

/** The recovery password and its confirmation, read back by `readNewRecoveryPassword`. */
export function NewRecoveryPasswordFields({ disabled }: NewRecoveryPasswordFieldsProps) {
  const { t } = useTranslation();
  const userId = useMatrixClient().getSafeUserId();
  return (
    <Box direction="Column" gap="300">
      {/* A new password and its confirmation alone look like a change of the login password, and
          a password manager may offer to overwrite the saved login with them. This username,
          for password managers only, makes the recovery password an entry of its own. */}
      <div aria-hidden="true" style={UNSEEN}>
        <Input
          type="text"
          autoComplete="username"
          value={`${userId} recovery password`}
          readOnly
          aria-hidden="true"
          tabIndex={-1}
        />
      </div>
      <RecoveryPasswordField
        label={t('sharedUi.recoveryPassword.passwordLabel')}
        name="recoveryPasswordInput"
        disabled={disabled}
      />
      <RecoveryPasswordField
        label={t('sharedUi.recoveryPassword.confirmLabel')}
        name="recoveryPasswordConfirmInput"
        disabled={disabled}
      />
      <Text size="T200">{t('sharedUi.recoveryPassword.hint')}</Text>
    </Box>
  );
}

type NewRecoveryPasswordForm = HTMLFormElement & {
  recoveryPasswordInput?: HTMLInputElement;
  recoveryPasswordConfirmInput?: HTMLInputElement;
};

/** The typed password, trimmed, or what is wrong with it. */
export const readNewRecoveryPassword = (
  form: HTMLFormElement
): { password: string } | { error: 'tooShort' | 'mismatch' } => {
  const { recoveryPasswordInput, recoveryPasswordConfirmInput } = form as NewRecoveryPasswordForm;
  const password = recoveryPasswordInput?.value.trim() ?? '';
  const confirmation = recoveryPasswordConfirmInput?.value.trim() ?? '';
  if (!isSecretPasswordLongEnough(password)) return { error: 'tooShort' };
  if (password !== confirmation) return { error: 'mismatch' };
  return { password };
};
