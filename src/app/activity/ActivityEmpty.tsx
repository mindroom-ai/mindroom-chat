import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { isDestinationReturnActive } from '../routes/historyStack';
import { Page, PageHero, PageHeroSection } from '../ui/page/Page';
import { ActivityList } from './ActivityList';

/** The Activity section with no thread open: where the thread a row opens will show. */
export function ActivityEmpty() {
  const { t } = useTranslation();
  const location = useLocation();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  // A destination opens Activity itself, not the drawer that ordinarily holds the list.
  if (phone && isDestinationReturnActive(location)) {
    return (
      <Page>
        <ActivityList variant="page" />
      </Page>
    );
  }
  return (
    <Page>
      <PageHeroSection>
        <PageHero
          icon={<Icon size="600" src={Icons.Bell} />}
          title={t('activity.pickTitle')}
          // On a phone the list is in the menu, not beside the page.
          subTitle={t(phone ? 'activity.pickDescriptionPhone' : 'activity.pickDescription')}
        />
      </PageHeroSection>
    </Page>
  );
}
