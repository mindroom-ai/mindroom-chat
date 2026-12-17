import { useWorkspaceThemeProps } from '../theme/useTheme';
import { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { MobileFriendlyPageNav } from './MobileFriendly';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useDesktopPageNav } from './desktopPageNavState';
import { CONVERSATION_MIN_WIDTH, ResizablePanel } from '../ui/panels/ResizablePanel';
import { NoticeSlot } from '../ui/noticeSlots';
import { pageNavWidthStorageKey } from '../preferences/accountStorageKeys';

export function ResizablePageNav({
  children,
  onCollapse,
}: {
  children: ReactNode;
  onCollapse?: () => void;
}) {
  const workspace = useWorkspaceThemeProps();
  const { t } = useTranslation();
  const userId = useMatrixClient().getSafeUserId();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const { roomIdOrAlias } = useParams<'roomIdOrAlias'>();
  return (
    <ResizablePanel
      storageKey={pageNavWidthStorageKey(userId)}
      fullWidth={mobile}
      minContentWidth={!mobile && roomIdOrAlias ? CONVERSATION_MIN_WIDTH : undefined}
      resizeLabel={t('mindroomUi.sidebar.resizeNavigationPanel')}
      collapseLabel={t('sharedUi.mindroomNavigation.collapseNavigationPanel')}
      onCollapse={onCollapse}
      rootProps={workspace}
      testId="resizable-page-nav"
      overlay={mobile ? undefined : <NoticeSlot place="list" />}
    >
      {children}
    </ResizablePanel>
  );
}

export function CollapsiblePageNav({ children }: { children: ReactNode }) {
  const { canCollapse, setCollapsed } = useDesktopPageNav();
  return (
    <MobileFriendlyPageNav>
      <ResizablePageNav onCollapse={canCollapse ? () => setCollapsed(true) : undefined}>
        {children}
      </ResizablePageNav>
    </MobileFriendlyPageNav>
  );
}
