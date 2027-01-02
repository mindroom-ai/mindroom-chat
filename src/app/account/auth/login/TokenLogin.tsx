import { Box, Spinner, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { FieldError } from '../FiledError';
import { LoginError } from './loginUtil';

const TOKEN_ERROR_KEYS = {
  [LoginError.ServerNotAllowed]: 'sharedUi.tokenLogin.failedToLoginUnknownReason',
  [LoginError.InvalidServer]: 'sharedUi.tokenLogin.failedToLoginUnknownReason',
  [LoginError.Forbidden]: 'sharedUi.tokenLogin.invalidLoginToken',
  [LoginError.UserDeactivated]: 'sharedUi.tokenLogin.thisAccountHasBeenDeactivated',
  [LoginError.InvalidRequest]: 'sharedUi.tokenLogin.failedToLoginPartOfYourRequestDataIsInvalid',
  [LoginError.RateLimited]:
    'sharedUi.tokenLogin.failedToLoginYourLoginRequestHasBeenRateLimitedByServer',
  [LoginError.Unknown]: 'sharedUi.tokenLogin.failedToLoginUnknownReason',
} as const;

/** The message for a login token the homeserver did not accept. */
export function TokenLoginError({ error }: { error: LoginError }) {
  const { t } = useTranslation();
  return <FieldError message={t(TOKEN_ERROR_KEYS[error])} />;
}

export function TokenLogin({ storeFailed }: { storeFailed: boolean }) {
  const { t } = useTranslation();
  if (storeFailed) {
    return (
      <FieldError
        message={t(
          'sharedUi.tokenLogin.loginSucceededButThisBrowserCouldNotSaveTheAccountCheckStorage'
        )}
      />
    );
  }
  return (
    <Box justifyContent="Center" alignItems="Center" gap="200">
      <Spinner variant="Secondary" size="200" />
      <Text size="T300">{t('sharedUi.tokenLogin.tokenLogin')}</Text>
    </Box>
  );
}
