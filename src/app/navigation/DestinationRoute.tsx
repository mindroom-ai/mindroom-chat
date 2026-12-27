import { useEffect, useRef, useState } from 'react';
import { Box, Spinner, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { HOME_PATH } from '../routes/paths';
import { KitButton } from '../ui/kit/Button';
import { Page, PageMain } from '../ui/page/Page';
import { useDestinationNavigator } from './destinationContext';

/** Ingress, not a page: replace it or restore the preceding page for an overlay. */
export function DestinationRoute() {
  const { key, pathname, search } = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { openHref } = useDestinationNavigator();
  const handled = useRef<string>(undefined);
  const [waitingKey, setWaitingKey] = useState<string>();
  useEffect(() => {
    if (handled.current === key) return;
    if (openHref(`${pathname}${search}`, undefined, true)) handled.current = key;
    else setWaitingKey(key);
  }, [key, pathname, search, openHref]);

  if (waitingKey !== key) return null;
  return (
    <PageMain>
      <Page>
        <Box grow="Yes" direction="Column" alignItems="Center" justifyContent="Center" gap="400">
          <Box alignItems="Center" gap="200" role="status">
            <Spinner variant="Secondary" size="200" aria-hidden />
            <Text size="T300">{t('mindroomUi.threads.mindroomRoomTimeline.loading')}</Text>
          </Box>
          <KitButton
            onClick={() => {
              // Replace the canceled entry so Forward cannot replay it.
              handled.current = key;
              void navigate(HOME_PATH, { replace: true });
            }}
          >
            {t('mindroomUi.local-mindroom.connect.backToChat')}
          </KitButton>
        </Box>
      </Page>
    </PageMain>
  );
}
