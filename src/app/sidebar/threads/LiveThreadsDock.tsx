import { useId, type RefObject } from 'react';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useLiveThreadWorkflow } from '../../threads/page/useLiveThreadWorkflow';
import { useClosedNavCategoriesAtom } from '../../ui/nav/useClosedNavCategories';
import { ResizableThreadNavPanel } from './ResizableThreadNavPanel';
import { THREAD_NAV_CATEGORY_ID, ThreadNavCategory } from './ThreadNavCategory';

/** A footer of PageNav, outside its room/space list scroll and drag targets. */
export function LiveThreadsDock({
  spaceId,
  chromeRef,
}: {
  spaceId?: string;
  chromeRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const userId = useMatrixClient().getSafeUserId();
  const listId = useId();
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const closed = closedCategories.has(THREAD_NAV_CATEGORY_ID);
  const { scoped, outsideNeedsYou, pending } = useLiveThreadWorkflow(spaceId);

  return (
    <ResizableThreadNavPanel
      key={userId}
      userId={userId}
      closed={closed}
      resizable={!closed && scoped.length > 0}
      listId={listId}
      resizeLabel={t('threadNav.live.resize')}
      panelTestId="live-threads-dock"
      resizeTestId="live-threads-resize-handle"
      chromeRef={chromeRef}
    >
      <ThreadNavCategory
        userId={userId}
        spaceId={spaceId}
        pending={pending}
        listId={listId}
        closedCategories={closedCategories}
        setClosedCategories={setClosedCategories}
        scoped={scoped}
        outsideCount={outsideNeedsYou.length}
      />
    </ResizableThreadNavPanel>
  );
}
