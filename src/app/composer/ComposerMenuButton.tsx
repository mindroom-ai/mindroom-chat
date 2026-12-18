import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react';
import classNames from 'classnames';
import { FocusTrap } from 'focus-trap-react';
import type { Editor } from 'slate';
import { ReactEditor } from 'slate-react';
import { matchesHotkey } from '../shortcuts/shortcuts';
import { Box, Icon, Icons, toRem, type IconSrc, type RectCords } from 'folds';
import { BottomSheet } from '../ui/BottomSheet';
import { PopOut } from '../ui/directional';
import { IconButton, Menu } from '../ui/glass/GlassPrimitives';
import { IconTooltip } from '../ui/IconTooltip';
import { MenuEntry, MenuGroup } from '../ui/MenuEntry';
import { useLiveAnchor } from '../ui/useAnchoredCard';
import { useConversationHidden } from '../navigation/conversationView';
import * as css from './RoomInput.css';

export type ComposerMenuControls = {
  /** Runs the action and closes the menu. `afterClose` runs once the focus trap is gone. */
  choose(action: () => void, afterClose?: () => void): () => void;
  /** Closes the menu, then runs the action at the button's place (a board that opens there). */
  chooseAt(action: (anchor: RectCords) => void): () => void;
};

type ComposerMenuButtonProps = {
  /** The button's tooltip and aria-label, and the menu's name. */
  label: string;
  icon?: IconSrc;
  triggerContent?: ReactNode;
  buttonClassName?: string;
  /**
   * A picker's button: what is chosen, shown before the icon, and the button's name for it; the
   * label stays its tooltip and the menu's name.
   */
  face?: { content: ReactNode; label: string; className?: string };
  /** Opt into a bottom sheet instead of an anchored menu on a phone. */
  phoneSheetCloseLabel?: string;
  /** Ref to the trigger button, for callers that restore focus across a subtree swap. */
  triggerButtonRef?: MutableRefObject<HTMLButtonElement | null>;
  /** A trigger that moves as its toolbar reallocates space. */
  liveAnchor?: boolean;
  /** Where focus goes if reflow removes the trigger and closes the menu. */
  unavailableFocus?: RefObject<HTMLButtonElement | null>;
  available?: boolean;
  /** Keep focus on pointer down until the caller has saved the editor selection. */
  beforeOpen?: () => void;
  /** Resume typing when the pointer dismisses the menu at its covered opener. */
  editorOnTriggerDismiss?: Editor;
  /** The menu's entries, `MenuEntry` rows that close the menu through the controls. */
  children(controls: ComposerMenuControls): ReactNode;
};

const arrowKey = (name: 'arrowdown' | 'arrowup') => (event: KeyboardEvent) =>
  matchesHotkey(name, event);

/**
 * A composer icon button that opens a small menu above it. Arrow keys move between the entries,
 * Escape closes the menu and focus returns to the button, and the menu closes as the conversation
 * hides.
 */
export function ComposerMenuButton({
  label,
  icon,
  triggerContent,
  buttonClassName,
  face,
  phoneSheetCloseLabel,
  triggerButtonRef,
  liveAnchor,
  unavailableFocus,
  available = true,
  beforeOpen,
  editorOnTriggerDismiss,
  children,
}: ComposerMenuButtonProps) {
  const [open, setOpen] = useState<RectCords | { closeLabel: string }>();
  const fixedAnchor = open && !('closeLabel' in open) ? open : undefined;
  const sheet = open && 'closeLabel' in open ? open : undefined;
  const conversationHidden = useConversationHidden();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const getButton = useCallback(() => buttonRef.current, []);
  const anchor =
    useLiveAnchor(liveAnchor && fixedAnchor ? getButton : undefined, undefined, menuRef) ??
    fixedAnchor;
  const afterCloseRef = useRef<() => void>(undefined);
  const focusButton = () => buttonRef.current?.focus();
  // A changing toolbar may stop needing the menu; a hidden conversation cannot own focus.
  if (open && (conversationHidden || !available)) {
    afterCloseRef.current = conversationHidden
      ? undefined
      : () => unavailableFocus?.current?.focus();
    setOpen(undefined);
  }

  useEffect(() => {
    if (open) return;
    const afterClose = afterCloseRef.current;
    afterCloseRef.current = undefined;
    if (!conversationHidden) afterClose?.();
  }, [open, conversationHidden]);

  const close = () => {
    setOpen(undefined);
    return true;
  };
  const controls: ComposerMenuControls = {
    choose: (action, afterClose) => () => {
      // A picker's choice brings focus back to its button, as Escape does.
      afterCloseRef.current = afterClose ?? (face && !sheet ? focusButton : undefined);
      setOpen(undefined);
      action();
    },
    chooseAt: (action) => () => {
      const at = buttonRef.current?.getBoundingClientRect() ?? anchor;
      setOpen(undefined);
      if (at) action(at);
    },
  };

  if (!available) return null;

  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="Start"
      offset={8}
      content={
        anchor ? (
          <FocusTrap
            focusTrapOptions={{
              initialFocus: beforeOpen ? undefined : false,
              // A resize can move the focused menu row back onto the toolbar.
              fallbackFocus: beforeOpen ? () => menuRef.current ?? document.body : undefined,
              returnFocusOnDeactivate: false,
              isKeyForward: arrowKey('arrowdown'),
              isKeyBackward: arrowKey('arrowup'),
              // The shared Menu drops the click that ends this press on the opener.
              clickOutsideDeactivates: (event) => {
                const trigger = buttonRef.current;
                const point = 'changedTouches' in event ? event.changedTouches[0] : event;
                if (
                  editorOnTriggerDismiss &&
                  point &&
                  event.target === menuRef.current?.closest('[data-popout]') &&
                  trigger?.contains(
                    document.elementsFromPoint(point.clientX, point.clientY)[1] ?? null
                  )
                ) {
                  event.preventDefault();
                  afterCloseRef.current = () => {
                    const active = document.activeElement;
                    if (active !== document.body && active !== trigger) return;
                    const marks = editorOnTriggerDismiss.marks;
                    ReactEditor.focus(editorOnTriggerDismiss);
                    editorOnTriggerDismiss.marks = marks;
                  };
                }
                return close();
              },
              escapeDeactivates: () => {
                afterCloseRef.current = focusButton;
                return close();
              },
            }}
          >
            {/* A long list scrolls inside the menu's rim, which stays put around it. */}
            <Menu
              ref={menuRef}
              tabIndex={beforeOpen ? -1 : undefined}
              role="menu"
              aria-label={label}
              style={{
                display: 'flex',
                flexDirection: 'column',
                minWidth: toRem(200),
                maxHeight: 'min(20rem, 50vh)',
              }}
            >
              <div style={{ minHeight: 0, overflowY: 'auto' }}>
                <MenuGroup>{children(controls)}</MenuGroup>
              </div>
            </Menu>
          </FocusTrap>
        ) : null
      }
    >
      <IconTooltip position="Top" label={label}>
        {(triggerRef) => (
          <IconButton
            ref={(element: HTMLButtonElement | null) => {
              buttonRef.current = element;
              if (triggerButtonRef) triggerButtonRef.current = element;
              triggerRef(element);
            }}
            onMouseDown={beforeOpen ? (event) => event.preventDefault() : undefined}
            onClick={(event: MouseEvent<HTMLButtonElement>) => {
              if (open) setOpen(undefined);
              else if (phoneSheetCloseLabel) {
                // Safari doesn't focus a button on tap. Give the sheet's FocusScope its opener.
                event.currentTarget.focus();
                setOpen({ closeLabel: phoneSheetCloseLabel });
              } else {
                beforeOpen?.();
                setOpen(event.currentTarget.getBoundingClientRect());
              }
            }}
            aria-label={face?.label ?? label}
            aria-haspopup={sheet || (!open && phoneSheetCloseLabel) ? 'dialog' : 'menu'}
            aria-expanded={open !== undefined}
            variant="SurfaceVariant"
            radii="300"
            size="300"
            className={classNames(
              face ? [css.ComposerPickerButton, face.className] : css.ComposerIconButton,
              buttonClassName
            )}
          >
            {face?.content}
            {triggerContent ?? (icon && <Icon size={face ? '50' : undefined} src={icon} />)}
          </IconButton>
        )}
      </IconTooltip>
      {sheet && (
        <BottomSheet title={label} closeLabel={sheet.closeLabel} requestClose={close} fitContent>
          <Menu aria-label={label} appearance="inherit">
            <MenuGroup>{children(controls)}</MenuGroup>
          </Menu>
        </BottomSheet>
      )}
    </PopOut>
  );
}

export type ComposerRadioMenuEntryProps = {
  label: string;
  checked: boolean;
  badge?: ReactNode;
  before?: ReactNode;
  description?: string;
  onSelect: () => void;
};

/** A radio-selection entry in a composer picker menu, with checkmark and trailing badge. */
export function ComposerRadioMenuEntry({
  label,
  checked,
  badge,
  before,
  description,
  onSelect,
}: ComposerRadioMenuEntryProps) {
  return (
    <MenuEntry
      role="menuitemradio"
      aria-checked={checked}
      fill={checked ? 'Soft' : 'None'}
      className={css.ComposerMenuItem}
      label={label}
      description={description}
      before={before}
      after={
        <Box as="span" alignItems="Center" gap="200">
          {checked && <Icon size="50" src={Icons.Check} aria-hidden="true" />}
          {badge}
        </Box>
      }
      onSelect={onSelect}
    />
  );
}
