import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import classNames from 'classnames';
import { FocusTrap } from 'focus-trap-react';
import type { Editor } from 'slate';
import { ReactEditor } from 'slate-react';
import { stopPropagation } from '../lib/keyboard';
import { mobileOrTablet } from '../lib/user-agent';
import { matchesHotkey } from '../shortcuts/shortcuts';
import { Box, Icon, Icons, toRem, type IconSrc, type RectCords } from 'folds';
import { BottomSheet } from '../ui/BottomSheet';
import { PopOut } from '../ui/directional';
import { IconButton, Menu } from '../ui/glass/GlassPrimitives';
import { IconTooltip } from '../ui/IconTooltip';
import { MenuEntry, MenuGroup } from '../ui/MenuEntry';
import { useConversationHidden } from '../navigation/conversationView';
import { preventRepeatedEnterActivation } from './composerButtonKeys';
import * as css from './RoomInput.css';

export type ComposerMenuControls = {
  /** Schedules the close and runs the action synchronously. */
  choose(
    action: () => void | boolean,
    options?: { restoreTriggerFocus?: boolean; afterClose?: (clickCount: number) => void }
  ): (event?: Pick<MouseEvent<HTMLButtonElement>, 'detail'>) => void;
  /** Closes the menu, then runs the action at the button's place (a board that opens there). */
  chooseAt(action: (anchor: RectCords) => void): () => void;
};

const MENU_OFFSET = 8;

type ComposerMenuButtonProps = {
  /** The button's tooltip and aria-label, and the menu's name. */
  label: string;
  icon: IconSrc;
  /**
   * A picker's button: what is chosen, shown before the icon, and the button's name for it; the
   * label stays its tooltip and the menu's name.
   */
  face?: { content: ReactNode; label: string; className?: string };
  /** Opt into a bottom sheet instead of an anchored menu on a phone. */
  phoneSheetCloseLabel?: string;
  /** Ref to the trigger button, for callers that restore focus across a subtree swap. */
  triggerButtonRef?: MutableRefObject<HTMLButtonElement | null>;
  /** Resume typing when the pointer dismisses the menu at its covered opener. */
  editorOnTriggerDismiss?: Editor;
  /** Adjust the anchor using the rendered menu's height plus its gap. */
  placeAnchor?: (trigger: RectCords, clearance: number) => RectCords;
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
  face,
  phoneSheetCloseLabel,
  triggerButtonRef,
  editorOnTriggerDismiss,
  placeAnchor,
  children,
}: ComposerMenuButtonProps) {
  const [open, setOpen] = useState<
    { anchor: RectCords; measured?: true } | { closeLabel: string }
  >();
  const anchored = open && 'anchor' in open ? open : undefined;
  const anchor = anchored?.anchor;
  const sheet = open && 'closeLabel' in open ? open : undefined;
  const conversationHidden = useConversationHidden();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const afterCloseRef = useRef<() => void>(undefined);
  const focusButton = () => buttonRef.current?.focus();
  // Only the conversation's inline More actions uses the editor dismissal behavior.
  const inlineKeyDown = editorOnTriggerDismiss ? preventRepeatedEnterActivation : undefined;
  if (open && conversationHidden) setOpen(undefined);

  // Measure once before paint and let PopOut place the menu at the updated anchor.
  useLayoutEffect(() => {
    if (!anchored || anchored.measured || !placeAnchor || !menuRef.current) return;
    const { height } = menuRef.current.getBoundingClientRect();
    setOpen({ anchor: placeAnchor(anchored.anchor, height + MENU_OFFSET), measured: true });
  }, [anchored, placeAnchor]);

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
    choose: (action, options) => (event) => {
      // A picker's choice brings focus back to its button, as Escape does.
      afterCloseRef.current = face && !sheet ? focusButton : undefined;
      if (options?.restoreTriggerFocus && !face && !sheet) {
        afterCloseRef.current = () => {
          // If closing left focus on the body, keep typing in this composer's pane.
          if (document.activeElement === document.body) focusButton();
        };
      }
      const afterClose = options?.afterClose;
      if (afterClose && !sheet) {
        const clickCount = event?.detail ?? 1;
        afterCloseRef.current = () => afterClose(clickCount);
      }
      setOpen(undefined);
      if (action() === false && afterClose) afterCloseRef.current = undefined;
    },
    chooseAt: (action) => () => {
      const at = buttonRef.current?.getBoundingClientRect() ?? anchor;
      setOpen(undefined);
      if (at) action(at);
    },
  };

  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="Start"
      offset={MENU_OFFSET}
      content={
        anchor ? (
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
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
                    if (mobileOrTablet()) {
                      trigger.focus({ preventScroll: true });
                      return;
                    }
                    const marks = editorOnTriggerDismiss.marks;
                    ReactEditor.focus(editorOnTriggerDismiss);
                    editorOnTriggerDismiss.marks = marks;
                  };
                }
                return close();
              },
              escapeDeactivates: (event) => {
                if (!stopPropagation(event)) return false;
                afterCloseRef.current = focusButton;
                return close();
              },
            }}
          >
            {/* A long list scrolls inside the menu's rim, which stays put around it. */}
            <Menu
              ref={menuRef}
              onKeyDownCapture={inlineKeyDown}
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
            onKeyDownCapture={inlineKeyDown}
            onClick={(event: MouseEvent<HTMLButtonElement>) => {
              if (open) setOpen(undefined);
              else if (phoneSheetCloseLabel) {
                // Safari doesn't focus a button on tap. Give the sheet's FocusScope its opener.
                event.currentTarget.focus();
                setOpen({ closeLabel: phoneSheetCloseLabel });
              } else setOpen({ anchor: event.currentTarget.getBoundingClientRect() });
            }}
            aria-label={face?.label ?? label}
            aria-haspopup={sheet || (!open && phoneSheetCloseLabel) ? 'dialog' : 'menu'}
            aria-expanded={open !== undefined}
            variant="SurfaceVariant"
            radii="300"
            size="300"
            className={
              face ? classNames(css.ComposerPickerButton, face.className) : css.ComposerIconButton
            }
          >
            {face?.content}
            <Icon size={face ? '50' : undefined} src={icon} />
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
