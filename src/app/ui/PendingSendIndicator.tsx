import { useTranslation } from 'react-i18next';
import { color, config, Icon, Icons, Text } from 'folds';
import * as css from './PendingSendIndicator.css';

export function PendingSendIndicator({ label }: { label?: string } = {}) {
  const { t } = useTranslation();
  return (
    <Text
      as="span"
      size="T200"
      priority="300"
      className={css.Container}
      role="status"
      aria-label={label ?? t('mindroomUi.messages.pendingSendIndicator.messageSending')}
      title={label ?? t('mindroomUi.messages.pendingSendIndicator.waitingForServer')}
      style={
        label
          ? {
              gap: config.space.S100,
              flex: '1 1 0',
              minWidth: 0,
              maxInlineSize: 'max-content',
              overflowWrap: 'anywhere',
            }
          : undefined
      }
    >
      <Icon
        data-pending-send-icon="Clock"
        src={Icons.Clock}
        size="50"
        aria-hidden="true"
        style={label ? { flexShrink: 0 } : undefined}
      />
      {label}
    </Text>
  );
}

export const renderPendingSendIndicator = () => <PendingSendIndicator />;

export function FailedSendIndicator() {
  const { t } = useTranslation();
  return (
    <Text
      as="span"
      size="T200"
      priority="300"
      className={css.Container}
      style={{ color: color.Critical.Main }}
      role="status"
      aria-label={t('mindroomUi.messages.pendingSendIndicator.messageFailedToSend')}
      title={t('mindroomUi.messages.pendingSendIndicator.notSent')}
    >
      <Icon data-failed-send-icon="Warning" src={Icons.Warning} size="50" aria-hidden="true" />
    </Text>
  );
}

export const renderFailedSendIndicator = () => <FailedSendIndicator />;
