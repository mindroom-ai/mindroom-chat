import type { ReactNode } from 'react';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { KitButton } from '../ui/kit/Button';

export function ConnectionsConfigStatus({
  pending,
  retry,
  children,
}: {
  pending: boolean;
  retry?: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  if (pending)
    return (
      <Text size="T200" role="status">
        {t('mindroomUi.connectionsHost.loading')}
      </Text>
    );
  if (!retry) return children;
  return (
    <Box gap="200" wrap="Wrap" alignItems="Center">
      <Text size="T200" role="alert">
        {t('sharedUi.configConfig.failedToLoadClientConfigurationFile')}
      </Text>
      <KitButton size="sm" onClick={retry}>
        {t('sharedUi.configConfig.retry')}
      </KitButton>
    </Box>
  );
}
