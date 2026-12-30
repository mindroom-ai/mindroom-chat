import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { LazyThreadActionsMenu } from '../../threads/LazyThreadActionsMenu';
import type { ThreadActionsMenuProps } from '../../threads/ThreadActionsMenu';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { LoneTouchTarget, PairedTouchTarget } from '../../ui/styles/TouchTarget.css';
import { useObjectMenuState, type ObjectMenuOpening } from '../../ui/useObjectMenuState';
import { useObjectMenuTrigger } from '../../ui/useObjectMenuTrigger';

type ThreadRowTarget = Pick<
  ThreadActionsMenuProps,
  'room' | 'rootId' | 'threadRecord' | 'summaryText' | 'onOpenThread'
>;
type ThreadRowOpening = ObjectMenuOpening & { thread: ThreadRowTarget };
export type ThreadRowMenuControl = {
  expanded: boolean;
  open: (opening: ThreadRowOpening) => void;
};

/** Keep the opening above list changes, including during optimistic writes. */
export function useThreadRowMenuOwner(
  scope: string,
  fallbackFocus: () => void,
  hidesIgnored: boolean
) {
  const { opening, open, close } = useObjectMenuState<ThreadRowOpening>(scope, fallbackFocus);
  return {
    opening,
    open,
    menu: opening && (
      <LazyThreadActionsMenu
        key={`${opening.thread.room.roomId}:${opening.thread.rootId}`}
        {...opening.thread}
        ownPower
        shortcutless
        anchor={opening.anchor}
        opener={opening.trigger}
        onOpenThread={() => {
          if (close(opening)) opening.thread.onOpenThread?.();
        }}
        onClose={(ignored) => close(opening, true, hidesIgnored && ignored)}
      />
    ),
  };
}

export function useThreadRowMenu(
  getThread: () => ThreadRowTarget,
  { expanded, open }: ThreadRowMenuControl,
  paired = false
) {
  const { t } = useTranslation();
  const rowMenu = useObjectMenuTrigger((anchor, trigger) =>
    open({ anchor, trigger, thread: getThread() })
  );
  const more = (
    <IconButton
      type="button"
      variant="Background"
      size="300"
      radii="300"
      className={paired ? PairedTouchTarget : LoneTouchTarget}
      aria-label={t('threadActions.more')}
      {...rowMenu}
      aria-haspopup="menu"
      aria-expanded={expanded}
      onClick={({ currentTarget }) =>
        open({
          anchor: currentTarget.getBoundingClientRect(),
          trigger: currentTarget,
          thread: getThread(),
        })
      }
    >
      <Icon size="100" src={Icons.HorizontalDots} />
    </IconButton>
  );
  return { rowMenu, more };
}
