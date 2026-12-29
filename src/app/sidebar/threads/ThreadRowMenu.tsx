import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { LazyThreadActionsMenu } from '../../threads/LazyThreadActionsMenu';
import type { ThreadActionsMenuProps } from '../../threads/ThreadActionsMenu';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { LoneTouchTarget } from '../../ui/styles/TouchTarget.css';
import { useObjectMenuState } from '../../ui/useObjectMenuState';
import { useObjectMenuTrigger } from '../../ui/useObjectMenuTrigger';

export function useThreadRowMenu({
  room,
  rootId,
  threadRecord,
  summaryText,
  onOpenThread,
  onIgnore,
}: Pick<
  ThreadActionsMenuProps,
  'room' | 'rootId' | 'threadRecord' | 'summaryText' | 'onOpenThread'
> & { onIgnore?: () => void }) {
  const { t } = useTranslation();
  const { opening, open, close } = useObjectMenuState(`${room.roomId}:${rootId}`);
  const rowMenu = useObjectMenuTrigger(open);
  const more = (
    <IconButton
      type="button"
      variant="Background"
      size="300"
      radii="300"
      className={LoneTouchTarget}
      aria-label={t('threadActions.more')}
      aria-haspopup="menu"
      aria-expanded={!!opening}
      onClick={({ currentTarget }) => open(currentTarget.getBoundingClientRect(), currentTarget)}
    >
      <Icon size="100" src={Icons.HorizontalDots} />
    </IconButton>
  );
  return {
    rowMenu,
    more,
    menu: opening && (
      <LazyThreadActionsMenu
        room={room}
        rootId={rootId}
        summaryText={summaryText}
        threadRecord={threadRecord}
        ownPower
        shortcutless
        anchor={opening.anchor}
        onOpenThread={() => {
          if (close(opening)) onOpenThread?.();
        }}
        onClose={(ignored) => {
          if (close(opening, !ignored || !onIgnore) && ignored) onIgnore?.();
        }}
      />
    ),
  };
}
