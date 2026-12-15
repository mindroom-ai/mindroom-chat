import { IconListSearch } from '@tabler/icons-react';
import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { ACTIVITY_PATH } from '../routes/paths';
import { Page, PageContent, PageHeader } from '../ui/page/Page';
import { PageScroll } from '../ui/page/PageScroll';
import { PhoneBackButton } from '../ui/page/PhoneBackButton';
import { AgentActivityView } from './AgentActivityView';
import * as css from './agentAudit.css';

export function AgentAuditPage() {
  const { t } = useTranslation();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  return (
    <Page data-testid="agent-audit-view">
      <PageHeader balance={phone} className={css.Header}>
        <PhoneBackButton to={ACTIVITY_PATH} />
        <IconListSearch className={css.HeaderIcon} size={22} stroke={1.8} aria-hidden="true" />
        <Text as="h1" size="H3" truncate>
          {t('agentAudit.title')}
        </Text>
      </PageHeader>
      <PageScroll>
        <PageContent className={css.Content}>
          <AgentActivityView />
        </PageContent>
      </PageScroll>
    </Page>
  );
}
