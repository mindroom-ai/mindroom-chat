import { Fragment, useLayoutEffect, useRef, type MouseEvent } from 'react';
import classNames from 'classnames';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Editor, Transforms } from 'slate';
import { ReactEditor, useSlate } from 'slate-react';
import { Box, Icon, Icons, IconSrc } from 'folds';
import { IconButton, Line } from '../ui/glass/GlassPrimitives';
import { BlockType, MarkType } from '../editor/types';
import { isMarkActive, toggleMark } from '../editor/keyboard';
import { getActiveBlockFormat, toggleBlockFormat } from '../editor/blockFormat';
import { documentIsRightToLeft } from '../ui/directional';
import { IconTooltip } from '../ui/IconTooltip';
import { mobileOrTablet } from '../lib/user-agent';
import { preventRepeatedEnterActivation } from './composerButtonKeys';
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

/** Desktop/tablet formatting stays in the draft's toolbar, with CSS wrapping as needed. */
export function ComposerInlineFormatting({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const editor = useSlate();
  const slotRef = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);
  const label = t(expanded ? 'composer.hideFormatting' : 'composer.formatting');

  useLayoutEffect(() => {
    if (expanded && focusFirst.current) slotRef.current?.querySelector('button')?.focus();
    focusFirst.current = false;
  }, [expanded]);

  return (
    <div
      ref={slotRef}
      className={classNames(css.Slot, expanded && css.Toolbar)}
      data-inline-formatting=""
      role={expanded ? 'toolbar' : undefined}
      aria-label={expanded ? t('composer.formatting') : undefined}
      onKeyDownCapture={preventRepeatedEnterActivation}
      onClickCapture={(event) => {
        // Pointer activation targets this draft while keyboard activation stays in the toolbar.
        if (event.detail <= 0 || !(event.target instanceof Element)) return;
        const button = event.target.closest('button');
        if (!button) return;
        if (!ReactEditor.isFocused(editor)) {
          // Revealing tools is not editing. An idle tablet can keep focus on its toggle.
          if (button.hasAttribute('aria-expanded') && mobileOrTablet()) {
            button.focus({ preventScroll: true });
            return;
          }
          ReactEditor.focus(editor);
        }
        if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
      }}
      onKeyDown={(event) => {
        if (!expanded || event.defaultPrevented) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.querySelector<HTMLButtonElement>('[aria-expanded]')?.focus();
          onToggle();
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
      {expanded && renderFormatButtons(formatActions(editor), t, true)}
      <IconTooltip position="Top" label={label}>
        {(tooltipRef) => (
          <IconButton
            ref={tooltipRef}
            aria-label={label}
            aria-expanded={expanded}
            size="300"
            radii="300"
            className={classNames(roomCss.ComposerIconButton, css.Button)}
            onMouseDown={keepEditorFocus}
            onClick={(event) => {
              focusFirst.current = !expanded && event.detail === 0;
              onToggle();
            }}
          >
            {expanded ? (
              <Icon size="100" src={Icons.ChevronLeft} data-directional />
            ) : (
              <>
                <span className={css.RevealGlyph} dir="ltr" aria-hidden="true">
                  Aa
                </span>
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
    </div>
  );
}
