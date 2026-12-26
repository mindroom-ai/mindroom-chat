import { type RefCallback } from 'react';
import { IconPlug } from '@tabler/icons-react';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isConnectionsPath } from '../../routes/pathUtils';
import { useOpenConnections } from '../../destinations/useOpenConnections';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../ui/sidebar/SidebarItem';
import { useRailVisibilityMenuTrigger } from './railVisibilityMenuContext';

export function ConnectionsTab() {
  const { t } = useTranslation();
  const active = isConnectionsPath(useLocation().pathname);
  const open = useOpenConnections();
  const railMenuProps = useRailVisibilityMenuTrigger('connections');
  const label = t('settings.general.connections.sectionTitle');

  const renderButton = (anchor: RefCallback<HTMLElement>) => (
    <SidebarAvatar
      ref={anchor}
      as="button"
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      outlined
      onClick={() => open()}
      {...railMenuProps}
    >
      <IconPlug size={20} stroke={active ? 2.2 : 1.8} aria-hidden="true" />
    </SidebarAvatar>
  );

  return (
    <SidebarItem active={active}>
      <SidebarItemTooltip tooltip={label}>{renderButton}</SidebarItemTooltip>
    </SidebarItem>
  );
}
