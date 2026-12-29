import { useRef, type MouseEvent, type ReactNode } from 'react';
import { Icon, Icons, toRem, type IconSrc } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { PopOut } from '../directional';
import { IconButton, Menu } from '../glass/GlassPrimitives';
import * as scrollableMenuCss from '../ScrollableMenu.css';
import { stopPropagation } from '../../lib/keyboard';
import { LoneTouchTarget } from '../styles/TouchTarget.css';
import { useObjectMenuState } from '../useObjectMenuState';
import { useObjectMenuTrigger } from '../useObjectMenuTrigger';

type NavOptionsMenuProps = {
  /** The button's name; its own, so it is not taken for a room's More Options button. */
  label: string;
  /** The button's icon; defaults to vertical dots. */
  icon?: IconSrc;
  /** The menu's width in pixels. */
  width?: number;
  /** Explicit ARIA role on the menu container (labels it with `label` when set). */
  menuRole?: string;
  /** Touch-target or layout class on the trigger button; defaults to `LoneTouchTarget`. */
  buttonClassName?: string;
  /** Optional title/surface that opens this same menu with context gestures. */
  contextTarget?: (trigger: ReturnType<typeof useObjectMenuTrigger>) => ReactNode;
  /** Lets a header keep the options button in its existing group of actions. */
  wrapButton?: (button: ReactNode) => ReactNode;
  /** The menu's groups; `close` dismisses the menu, for entries that act. */
  children: (close: () => void) => ReactNode;
};

/**
 * An action or options button at the end of a navigation list's header (Home, Direct Messages, a
 * space), with the menu it opens below it.
 */
export function NavOptionsMenu({
  label,
  icon = Icons.VerticalDots,
  width = 160,
  menuRole,
  buttonClassName = LoneTouchTarget,
  contextTarget,
  wrapButton = (button) => button,
  children,
}: NavOptionsMenuProps) {
  const { opening, open, close: closeOpening } = useObjectMenuState();
  const optionsRef = useRef<HTMLButtonElement>(null);
  const trigger = useObjectMenuTrigger(
    (anchor, element) =>
      open({ anchor, trigger: element.tabIndex >= 0 ? element : (optionsRef.current ?? element) }),
    { point: false }
  );
  const close = () => {
    if (opening) closeOpening(opening);
  };
  const openButton = ({ currentTarget }: MouseEvent<HTMLButtonElement>) =>
    open({ anchor: currentTarget.getBoundingClientRect(), trigger: currentTarget });

  const menu = (
    <FocusTrap
      focusTrapOptions={{
        onDeactivate: close,
        escapeDeactivates: (event) => {
          if (!stopPropagation(event)) return false;
          if (opening) closeOpening(opening, true);
          return true;
        },
        clickOutsideDeactivates: true,
        initialFocus: false,
        returnFocusOnDeactivate: false,
      }}
    >
      <Menu
        role={menuRole}
        aria-label={menuRole ? label : undefined}
        className={scrollableMenuCss.ScrollableMenu}
        style={{ width: scrollableMenuCss.anchoredMenuWidth, maxWidth: toRem(width) }}
      >
        <div className={scrollableMenuCss.ScrollableMenuRows}>{children(close)}</div>
      </Menu>
    </FocusTrap>
  );

  return (
    <>
      {contextTarget?.(trigger)}
      {wrapButton(
        <IconButton
          ref={optionsRef}
          variant="Background"
          className={buttonClassName}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={Boolean(opening)}
          {...(contextTarget ? trigger : undefined)}
          onClick={openButton}
        >
          <Icon size="200" src={icon} />
        </IconButton>
      )}
      <PopOut anchor={opening?.anchor} position="Bottom" align="End" offset={6} content={menu} />
    </>
  );
}
