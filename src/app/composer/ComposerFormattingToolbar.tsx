import { Fragment, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import classNames from 'classnames';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Range, Transforms, type Editor } from 'slate';
import { ReactEditor, useSlate } from 'slate-react';
import { Box, Icon, Icons, IconSrc } from 'folds';
import { IconButton, Line } from '../ui/glass/GlassPrimitives';
import { BlockType, MarkType } from '../editor/types';
import { isMarkActive, toggleMark } from '../editor/keyboard';
import { getActiveBlockFormat, toggleBlockFormat } from '../editor/blockFormat';
import { documentIsRightToLeft } from '../ui/directional';
import { IconTooltip } from '../ui/IconTooltip';
import { MenuEntry } from '../ui/MenuEntry';
import { ComposerMenuButton } from './ComposerMenuButton';
import * as css from './ComposerFormattingToolbar.css';
import * as roomCss from './RoomInput.css';

const markControls = [
  { format: MarkType.Bold, icon: Icons.Bold, labelKey: 'sharedUi.toolbar.bold' },
  { format: MarkType.Italic, icon: Icons.Italic, labelKey: 'sharedUi.toolbar.italic' },
  { format: MarkType.Underline, icon: Icons.Underline, labelKey: 'sharedUi.toolbar.underline' },
  {
    format: MarkType.StrikeThrough,
    icon: Icons.Strike,
    labelKey: 'sharedUi.toolbar.strikeThrough',
  },
  { format: MarkType.Code, icon: Icons.Code, labelKey: 'sharedUi.toolbar.inlineCode' },
  { format: MarkType.Spoiler, icon: Icons.EyeBlind, labelKey: 'sharedUi.toolbar.spoiler' },
] as const;

const blockControls = [
  { format: BlockType.Heading, icon: Icons.Heading1, labelKey: 'sharedUi.toolbar.heading1' },
  { format: BlockType.BlockQuote, icon: Icons.BlockQuote, labelKey: 'sharedUi.toolbar.blockQuote' },
  { format: BlockType.CodeBlock, icon: Icons.BlockCode, labelKey: 'sharedUi.toolbar.blockCode' },
  {
    format: BlockType.UnorderedList,
    icon: Icons.UnorderList,
    labelKey: 'sharedUi.toolbar.unorderedList',
  },
  {
    format: BlockType.OrderedList,
    icon: Icons.OrderList,
    labelKey: 'sharedUi.toolbar.orderedList',
  },
] as const;

const markCount = markControls.length;
const formatCount = markCount + blockControls.length;
const formatActions = (editor: Editor) => {
  const activeBlock = getActiveBlockFormat(editor);
  return [
    ...markControls.map((control) => ({
      ...control,
      pressed: isMarkActive(editor, control.format),
      onPress: () => toggleMark(editor, control.format),
    })),
    ...blockControls.map((control) => ({
      ...control,
      pressed: activeBlock === control.format,
      onPress: () => toggleBlockFormat(editor, control.format),
    })),
  ];
};

// A pointer press would move focus, and with it the caret, out of the text box first.
const keepEditorFocus = (event: MouseEvent) => event.preventDefault();

function FormatButton({
  label,
  icon,
  pressed,
  onPress,
  inline,
}: {
  label: string;
  icon: IconSrc;
  pressed: boolean;
  onPress: () => void;
  inline?: boolean;
}) {
  return (
    <IconTooltip position="Top" label={label}>
      {(triggerRef) => (
        <IconButton
          ref={triggerRef}
          aria-label={label}
          aria-pressed={pressed}
          variant="SurfaceVariant"
          size="300"
          radii="300"
          className={inline ? classNames(css.Button, roomCss.ComposerIconButton) : undefined}
          onMouseDown={keepEditorFocus}
          onClick={onPress}
        >
          <Icon size="100" src={icon} filled={pressed} />
        </IconButton>
      )}
    </IconTooltip>
  );
}

const renderFormatButtons = (
  actions: ReturnType<typeof formatActions>,
  t: TFunction,
  inline: boolean
) =>
  actions.map(({ format, icon, labelKey, pressed, onPress }, index) => (
    <Fragment key={format}>
      {index === markCount && (
        <Line
          direction="Vertical"
          size="300"
          variant="SurfaceVariant"
          style={inline ? undefined : { height: '1.25rem' }}
          className={inline ? css.Divider : undefined}
        />
      )}
      <FormatButton
        label={t(labelKey)}
        icon={icon}
        pressed={pressed}
        onPress={onPress}
        inline={inline}
      />
    </Fragment>
  ));

/** The phone composer's formatting row: text marks, then line formats. */
export function ComposerFormattingToolbar() {
  const { t } = useTranslation();
  const actions = formatActions(useSlate());
  return (
    <Box
      role="toolbar"
      aria-label={t('composer.formatting')}
      gap="100"
      alignItems="Center"
      style={{ flexWrap: 'inherit' }}
    >
      {renderFormatButtons(actions, t, false)}
    </Box>
  );
}

type FormattingMetrics = { button: number; gap: number; divider: number };

/** Largest prefix that fits, counting the collapse button and, if needed, the overflow button. */
export function computeVisibleFormattingCount(
  slotWidth: number,
  { button, gap, divider }: FormattingMetrics
): number {
  for (let count = formatCount; count > 0; count -= 1) {
    const buttons = count + (count === formatCount ? 1 : 2);
    const rule = count > markCount ? divider + gap : 0;
    if (buttons * button + (buttons - 1) * gap + rule <= slotWidth) return count;
  }
  return 0;
}

/** The desktop/tablet formatting controls occupy the same slot whether collapsed or expanded. */
export function ComposerInlineFormatting({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const editor = useSlate();
  // null means even More and Hide cannot fit, so Aa opens the whole menu.
  const [visibleCount, setVisibleCount] = useState<number | null>(0);
  const directMenu = visibleCount === null;
  const showToolbar = expanded && !directMenu;
  const slotRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const overflowRef = useRef<HTMLButtonElement>(null);
  const focusSwap = useRef(false);
  const savedSelection = useRef<{
    document: Editor['children'];
    range: Editor['selection'];
    marks: Editor['marks'];
  }>(undefined);
  const label = t(expanded ? 'composer.hideFormatting' : 'composer.formatting');

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const trigger = toggleRef.current ?? overflowRef.current;
    if (!slot || !trigger) return undefined;
    const measure = () => {
      const { width, columnGap } = getComputedStyle(slot);
      const slotWidth = parseFloat(width);
      const button = parseFloat(getComputedStyle(trigger).width);
      const gap = parseFloat(columnGap);
      if (!(slotWidth > 0 && button > 0 && gap >= 0)) return;
      const count =
        slotWidth < 2 * button + gap
          ? null
          : computeVisibleFormattingCount(slotWidth, { button, gap, divider: 1 });
      const active = document.activeElement;
      const focused = Array.from(slot.querySelectorAll('button[aria-pressed]')).indexOf(
        active as HTMLButtonElement
      );
      // If a reflow removes the focused button, move focus to the surviving trigger.
      if (
        focused >= (count ?? 0) ||
        (active &&
          (count === null
            ? active === toggleRef.current
            : (!expanded || count === formatCount) && active === overflowRef.current))
      ) {
        if (count !== null && toggleRef.current) toggleRef.current.focus();
        else focusSwap.current = true;
      }
      setVisibleCount(count);
    };
    measure();
    // Neither box depends on how many formats are rendered, so these observations cannot loop.
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [expanded, directMenu]);

  useEffect(() => {
    if (!focusSwap.current) return;
    focusSwap.current = false;
    slotRef.current?.querySelector('button')?.focus();
  }, [expanded, visibleCount]);

  const toggle = (keyboard: boolean) => {
    focusSwap.current = keyboard || !!slotRef.current?.contains(document.activeElement);
    onToggle();
  };
  const aa = (
    <span className={css.RevealGlyph} dir="ltr" aria-hidden="true">
      Aa
    </span>
  );
  const toggleButton = !directMenu && (
    <IconTooltip position="Top" label={label}>
      {(tooltipRef) => (
        <IconButton
          ref={(button: HTMLButtonElement | null) => {
            toggleRef.current = button;
            tooltipRef(button);
          }}
          aria-label={label}
          aria-expanded={expanded}
          size="300"
          radii="300"
          className={classNames(roomCss.ComposerIconButton, css.Button)}
          onMouseDown={keepEditorFocus}
          onClick={(event) => toggle(event.detail === 0)}
        >
          {expanded ? (
            <Icon size="100" src={Icons.ChevronLeft} data-directional />
          ) : (
            <>
              {aa}
              <Icon
                className={css.RevealChevron}
                src={Icons.ChevronRight}
                data-directional
                aria-hidden="true"
              />
            </>
          )}
        </IconButton>
      )}
    </IconTooltip>
  );
  const actions = showToolbar || directMenu ? formatActions(editor) : [];
  const count = visibleCount ?? 0;
  return (
    <div
      ref={slotRef}
      className={classNames(css.Slot, showToolbar && css.Toolbar)}
      data-inline-formatting=""
      role={showToolbar ? 'toolbar' : undefined}
      aria-label={showToolbar ? t('composer.formatting') : undefined}
      onKeyDown={(event) => {
        if (
          !showToolbar ||
          event.defaultPrevented ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        if (event.key === 'Escape') {
          // FocusTrap handles Escape at document level, even before focus enters its menu.
          if (overflowRef.current?.getAttribute('aria-expanded') === 'true') return;
          event.preventDefault();
          event.stopPropagation();
          toggle(true);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
          const index = buttons.findIndex((button) => button === event.target);
          if (index < 0) return;
          event.preventDefault();
          const forward = (event.key === 'ArrowRight') !== documentIsRightToLeft();
          buttons[(index + (forward ? 1 : buttons.length - 1)) % buttons.length]?.focus();
        }
      }}
    >
      {showToolbar && renderFormatButtons(actions.slice(0, count), t, true)}
      <ComposerMenuButton
        icon={Icons.HorizontalDots}
        label={t(directMenu ? 'composer.formatting' : 'composer.moreFormatting')}
        triggerContent={directMenu ? aa : undefined}
        buttonClassName={css.Button}
        triggerButtonRef={overflowRef}
        liveAnchor
        available={directMenu || (showToolbar && count < formatCount)}
        unavailableFocus={toggleRef}
        editorOnTriggerDismiss={editor}
        beforeOpen={() => {
          savedSelection.current = {
            document: editor.children,
            range: editor.selection,
            marks: editor.marks,
          };
        }}
      >
        {({ choose }) =>
          actions.slice(count).map(({ format, icon, labelKey, pressed, onPress }, index) => (
            <Fragment key={format}>
              {index > 0 && count + index === markCount && <Line role="separator" size="300" />}
              <MenuEntry
                role="menuitemcheckbox"
                aria-checked={pressed}
                fill={pressed ? 'Soft' : 'None'}
                className={roomCss.ComposerMenuItem}
                label={t(labelKey)}
                icon={icon}
                trailing={pressed && <Icon size="50" src={Icons.Check} aria-hidden="true" />}
                onSelect={choose(
                  () => {
                    const saved = savedSelection.current;
                    savedSelection.current = undefined;
                    // A restore can replace the document without changing the draft key.
                    if (!saved?.range || saved.document !== editor.children) return;
                    if (!editor.selection || !Range.equals(saved.range, editor.selection)) {
                      Transforms.select(editor, saved.range);
                    }
                    editor.marks = saved.marks;
                    onPress();
                  },
                  () => {
                    // Focusing can restore the DOM selection through Slate, which resets marks.
                    const marks = editor.marks;
                    ReactEditor.focus(editor);
                    editor.marks = marks;
                  }
                )}
              />
            </Fragment>
          ))
        }
      </ComposerMenuButton>
      {toggleButton}
    </div>
  );
}
