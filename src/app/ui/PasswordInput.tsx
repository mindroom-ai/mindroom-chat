import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons } from 'folds';
import { IconButton } from './glass/GlassPrimitives';
import { TextField, type TextFieldProps } from './kit/TextField';

type PasswordInputProps = Omit<TextFieldProps, 'type' | 'after'>;

/** A password field with a button that shows or hides what was typed. */
export function PasswordInput({ ref, ...props }: PasswordInputProps) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);

  return (
    <TextField
      {...props}
      ref={ref}
      type={visible ? 'text' : 'password'}
      autoComplete={props.autoComplete ?? 'current-password'}
      after={
        <IconButton
          type="button"
          fill="None"
          disabled={props.disabled}
          size="300"
          radii="300"
          aria-label={visible ? t('sharedUi.passwordInput.hide') : t('sharedUi.passwordInput.show')}
          aria-pressed={visible}
          onClick={() => setVisible((current) => !current)}
        >
          <Icon size="100" src={visible ? Icons.EyeBlind : Icons.Eye} />
        </IconButton>
      }
    />
  );
}
