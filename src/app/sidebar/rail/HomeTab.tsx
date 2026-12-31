import { Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { useHomeIndexSelected, useHomeSelected } from '../../routes/useHomeSelected';
import { HOME_MENU_WIDTH, HomeMenu, useHomeMenuRoomIds } from '../home/HomeMenu';
import { SectionTab } from './SectionTab';

type HomeTabProps = {
  /**
   * Lets the navigation panel take the click, given whether Home is shown and whether an open
   * panel may collapse; true when it did.
   */
  onSelect?: (selected: boolean, allowCollapse?: boolean) => boolean;
};

/**
 * The Home button of the icon rail. From another section, it opens the landing page on phones
 * or the last Home route on desktop. If the panel does not handle a click in Home, it returns to
 * the landing page or stays there, closing the drawer on phones.
 */
export function HomeTab({ onSelect }: HomeTabProps) {
  const { t } = useTranslation();
  const selected = useHomeSelected();
  const atRoot = useHomeIndexSelected();
  const roomIds = useHomeMenuRoomIds();
  return (
    <SectionTab
      section="home"
      selected={selected}
      atRoot={atRoot}
      label={t('nav.home')}
      icon={Icons.Home}
      rooms={roomIds}
      menuWidth={HOME_MENU_WIDTH}
      menu={(close) => (
        <HomeMenu roomIds={roomIds} onClose={close} onOpenSection={() => onSelect?.(false)} />
      )}
      onSelect={onSelect}
    />
  );
}
