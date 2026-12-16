import { useTranslation } from 'react-i18next';
import { readCallAppName } from '../../matrix/protocol/callRow';

/** The app's display name (not a link), or the generic title for an unnamed external call. */
export const useExternalCallTitle = (
  call: { source?: 'external'; appName?: string | null } | null | undefined
): string | undefined => {
  const { t } = useTranslation();
  if (call?.source !== 'external') return undefined;
  const appName = readCallAppName(call.appName);
  return appName === undefined
    ? t('featureUi.calls.external.title')
    : t('featureUi.calls.external.inApp', { appName });
};
