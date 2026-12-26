import { useOpenDestination } from '../../navigation/destinationContext';
import { RefCallback } from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../ui/sidebar/SidebarItem';
import { useThreadsNeedsYouCount } from '../../activity/useActivityRows';
import { ActivityBadge } from '../../activity/ActivityBadge';
import { useThreadsSelected } from '../../routes/useThreadsSelected';
import { useRailVisibilityMenuTrigger } from './railVisibilityMenuContext';

type ThreadsTabProps = {
  /** Lets the navigation panel take the click, given whether Threads is shown; true when it did. */
  onSelect?: (selected: boolean) => boolean;
};

/** The Threads button of the icon rail: threads across every room, counting those that wait for you. */
export function ThreadsTab({ onSelect }: ThreadsTabProps) {
  const openDestination = useOpenDestination();
  const active = useThreadsSelected();
  const { t } = useTranslation();
  const waiting = useThreadsNeedsYouCount();
  const railMenuProps = useRailVisibilityMenuTrigger('threads');
  const label = waiting > 0 ? t('threadsPage.needsYouLabel', { count: waiting }) : t('nav.threads');

  const openThreads = () => {
    if (onSelect?.(active)) return;
    openDestination({ destination: 'page/threads' });
  };

  const renderButton = (tooltipAnchor: RefCallback<HTMLElement>) => (
    <SidebarAvatar
      ref={tooltipAnchor}
      as="button"
      aria-label={label}
      outlined
      onClick={openThreads}
      {...railMenuProps}
    >
      <Icon filled={active} src={Icons.Thread} />
    </SidebarAvatar>
  );

  return (
    <SidebarItem active={active}>
      <SidebarItemTooltip tooltip={t('nav.threads')}>{renderButton}</SidebarItemTooltip>
      {waiting > 0 && (
        <SidebarItemBadge hasCount>
          <ActivityBadge count={waiting} needsYou />
        </SidebarItemBadge>
      )}
    </SidebarItem>
  );
}
