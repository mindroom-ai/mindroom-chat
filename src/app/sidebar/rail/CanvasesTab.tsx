import { useOpenDestination } from '../../navigation/destinationContext';
import { RefCallback, useMemo } from 'react';
import { Icon } from 'folds';
import { useTranslation } from 'react-i18next';
import { CanvasIcon } from '../../ui/CanvasIcon';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../ui/sidebar/SidebarItem';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useAccountData } from '../../matrix/hooks/useAccountData';
import { useCanvasesSelected } from '../../routes/useCanvasesSelected';
import { useHasListedCanvases } from '../../canvas/canvasIndex';
import { PINNED_CANVASES_TYPE, readPinnedCanvases } from '../../canvas/pinnedCanvases';
import { useRailVisibilityMenuTrigger } from './railVisibilityMenuContext';

/** Whether the account has a canvas to list: one in this session's index, or a pinned one. */
export function useHasCanvases(): boolean {
  const mx = useMatrixClient();
  const listed = useHasListedCanvases(mx);
  const pinEvent = useAccountData(PINNED_CANVASES_TYPE);
  const pinned = useMemo(() => readPinnedCanvases(pinEvent?.getContent()).length > 0, [pinEvent]);
  return listed || pinned;
}

/** The Canvases button of the icon rail, shown once there is a canvas to list. */
export function CanvasesTab() {
  const openDestination = useOpenDestination();
  const active = useCanvasesSelected();
  const { t } = useTranslation();
  const hasCanvases = useHasCanvases();
  const railMenuProps = useRailVisibilityMenuTrigger('canvases');
  const label = t('mindroomUi.canvases.title');

  // Stays visible while the Canvases page is open, even after its last canvas went away.
  const visible = hasCanvases || active;
  if (!visible) return null;

  const renderButton = (tooltipAnchor: RefCallback<HTMLElement>) => (
    <SidebarAvatar
      ref={tooltipAnchor}
      as="button"
      aria-label={label}
      outlined
      onClick={() => openDestination({ destination: 'page/canvases' })}
      {...railMenuProps}
    >
      <Icon filled={active} src={CanvasIcon} />
    </SidebarAvatar>
  );

  return (
    <SidebarItem active={active}>
      <SidebarItemTooltip tooltip={label}>{renderButton}</SidebarItemTooltip>
    </SidebarItem>
  );
}
