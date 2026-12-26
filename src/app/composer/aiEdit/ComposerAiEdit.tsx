import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Icon, Icons } from 'folds';
import { IconSparkles } from '@tabler/icons-react';
import { ReactEditor } from 'slate-react';
import type { Editor, Range } from 'slate';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { isComposingKey, matchesHotkey } from '../../shortcuts/shortcuts';
import { usePressHold } from '../composerExpansion';
import { ComposerIconButton } from '../RoomInput.css';
import { presets, type useComposerAiEdit } from './useComposerAiEdit';
import { wordDiff } from './wordDiff';
import * as css from './ComposerAiEdit.css';

type AiEdit = Omit<ReturnType<typeof useComposerAiEdit>, 'isActive'>;
const keepSelection = (event: { preventDefault(): void }) => event.preventDefault();
const selectionPress = { onPointerDown: keepSelection, onMouseDown: keepSelection };
const focusInput = (node: HTMLInputElement | HTMLButtonElement | null) => node?.focus();
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

function SelectionActions({ ai }: { ai: AiEdit }) {
  const { t } = useTranslation();
  return (
    <>
      <KitButton
        tone="primary"
        size="sm"
        pill
        className={css.ActionButton}
        before={<IconSparkles size={13} stroke={1.8} aria-hidden />}
        {...selectionPress}
        onClick={() => ai.submit('fix')}
      >
        {t('composer.aiEdit.actions.fix')}
      </KitButton>
      <span className={css.Hairline} aria-hidden />
      {ai.showVoice && (
        <KitButton
          fill="None"
          size="sm"
          pill
          className={css.ActionButton}
          before={<Icon size="100" src={Icons.Mic} aria-hidden />}
          {...selectionPress}
          onClick={ai.speak}
        >
          {t('composer.aiEdit.actions.voice')}
        </KitButton>
      )}
      <KitButton
        fill="None"
        size="sm"
        pill
        className={css.ActionButton}
        {...selectionPress}
        onClick={() => ai.open(true)}
      >
        {t('composer.aiEdit.prompt')}
      </KitButton>
    </>
  );
}

type SelectionPillProps = {
  ai: AiEdit;
  editor: Editor;
  root: RefObject<HTMLDivElement | null>;
  range: Range;
};

export function AiEditSelectionPill({
  phone = false,
  ...props
}: SelectionPillProps & { phone?: boolean }) {
  return phone ? (
    <PhoneSelectionPill ai={props.ai} editor={props.editor} root={props.root} />
  ) : (
    <DesktopSelectionPill {...props} />
  );
}

function hasVisibleSelection(editable: HTMLElement) {
  const selection = window.getSelection();
  return (
    editable.contains(document.activeElement) &&
    selection !== null &&
    !selection.isCollapsed &&
    selection.rangeCount > 0 &&
    editable.contains(selection.anchorNode) &&
    editable.contains(selection.focusNode)
  );
}

function PhoneSelectionPill({ ai, editor, root }: Omit<SelectionPillProps, 'range'>) {
  const { t } = useTranslation();
  const pill = useRef<HTMLDivElement>(null);
  const editable = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  const sync = useCallback(() => {
    const element = editable.current;
    if (pill.current?.contains(document.activeElement)) return;
    setVisible(element !== null && hasVisibleSelection(element));
  }, []);
  const onPressingChange = useCallback(
    (held: boolean) => {
      // iOS may blur on press; keep the button mounted until its click has landed.
      if (!held) sync();
    },
    [sync]
  );
  const { active: pressActive, reset: resetPress, onPointerDown } = usePressHold(onPressingChange);

  useLayoutEffect(() => {
    let element: HTMLElement | null | undefined;
    try {
      element = ReactEditor.toDOMNode(editor, editor);
    } catch {
      element = root.current?.querySelector<HTMLElement>('[contenteditable]');
    }
    editable.current = element ?? null;
    // Slate can retain a range after the live selection has been dismissed.
    sync();
    if (!element) return undefined;

    const blur = ({ relatedTarget }: FocusEvent) => {
      const intoPill = relatedTarget instanceof Node && pill.current?.contains(relatedTarget);
      if (pressActive() || intoPill) return;
      setVisible(false);
    };
    const selectionChange = () => {
      if (hasVisibleSelection(element)) setVisible(true);
      else if (!pressActive() && !pill.current?.contains(document.activeElement)) setVisible(false);
    };
    element.addEventListener('blur', blur);
    element.addEventListener('focus', sync);
    document.addEventListener('selectionchange', selectionChange);
    return () => {
      element.removeEventListener('blur', blur);
      element.removeEventListener('focus', sync);
      document.removeEventListener('selectionchange', selectionChange);
      resetPress();
      editable.current = null;
    };
  }, [editor, root, sync, pressActive, resetPress]);

  if (!visible) return null;
  // Keep the bar out of the editor's flow so WKWebView's native selection stays aligned.
  return (
    <div
      ref={pill}
      className={classNames(css.PhoneSelection, css.Phone)}
      role="group"
      aria-label={t('composer.aiEdit.selection')}
      onPointerDown={onPointerDown}
      onBlur={({ currentTarget, relatedTarget }) => {
        const staysInside =
          relatedTarget instanceof Node &&
          (currentTarget.contains(relatedTarget) || editable.current?.contains(relatedTarget));
        if (!pressActive() && !staysInside) setVisible(false);
      }}
    >
      <SelectionActions ai={ai} />
    </div>
  );
}

function DesktopSelectionPill({ ai, editor, root, range }: SelectionPillProps) {
  const { t } = useTranslation();
  const pill = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = root.current;
    const element = pill.current;
    if (!element || !container) return undefined;
    const scrollport = container.querySelector('[data-composer-editor-scrollport]');
    const viewport = window.visualViewport;
    const place = () => {
      element.style.visibility = 'hidden';
      try {
        const rect = ReactEditor.toDOMRange(editor, range).getBoundingClientRect();
        const bounds = container.getBoundingClientRect();
        const port = scrollport?.getBoundingClientRect() ?? bounds;
        const viewportLeft = viewport?.offsetLeft ?? 0;
        const top = viewport?.offsetTop ?? 0;
        const right = Math.min(bounds.right, viewportLeft + (viewport?.width ?? window.innerWidth));
        const bottom = top + (viewport?.height ?? window.innerHeight);
        const left = Math.max(bounds.left, viewportLeft);
        const visibleLeft = Math.max(left, port.left, rect.left);
        const visibleRight = Math.min(right, port.right, rect.right);
        const visibleTop = Math.max(top, port.top, rect.top);
        const visibleBottom = Math.min(bottom, port.bottom, rect.bottom);
        if (visibleLeft >= visibleRight || visibleTop >= visibleBottom) return;

        element.style.maxInlineSize = `${right - left}px`;
        const { offsetWidth: w, offsetHeight: h } = element;
        const x = clamp((visibleLeft + visibleRight - w) / 2, left, right - w);
        // The scrollport clips the selection, not its toolbar. Put the pill above the text,
        // even outside the composer, rather than covering the selection in a short editor.
        const above = visibleTop - h - 8;
        const y = above >= top ? above : visibleBottom + 8;
        if (y + h > bottom) return;
        const origin =
          getComputedStyle(container).direction === 'rtl' ? bounds.right - w : bounds.left;
        element.style.transform = `translate(${x - origin}px, ${y - bounds.top}px)`;
        element.style.visibility = 'visible';
      } catch {
        // Slate may be replacing DOM nodes during a draft change.
      }
    };
    place();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    resize?.observe(container);
    resize?.observe(element);
    if (scrollport) resize?.observe(scrollport);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize?.disconnect();
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [editor, range, root]);
  return (
    <div
      ref={pill}
      className={css.FloatingPill}
      role="group"
      aria-label={t('composer.aiEdit.selection')}
    >
      <SelectionActions ai={ai} />
    </div>
  );
}

export function AiEditSparkle({ ai }: { ai: AiEdit }) {
  const { t } = useTranslation();
  if (!ai.showButton) return null;
  const label = t('composer.aiEdit.actions.custom');
  return (
    <IconTooltip label={label} position="Top" shortcut="aiEdit">
      {(ref) => (
        <IconButton
          ref={ref}
          type="button"
          size="300"
          radii="300"
          variant="SurfaceVariant"
          className={ComposerIconButton}
          aria-label={label}
          {...shortcutAttributes('aiEdit')}
          onMouseDown={keepSelection}
          onClick={() => ai.open()}
        >
          <IconSparkles className={css.SparkleIcon} stroke={1.65} aria-hidden />
        </IconButton>
      )}
    </IconTooltip>
  );
}

function Status({
  children,
  error,
  listening,
}: {
  children: ReactNode;
  error?: boolean;
  listening?: boolean;
}) {
  return (
    <div className={css.Status} role={error ? 'alert' : 'status'}>
      {listening ? (
        <span className={css.Listening} aria-hidden />
      ) : (
        <IconSparkles className={css.AccentIcon} size={14} stroke={1.75} aria-hidden />
      )}
      <span className={error ? css.ErrorText : css.StatusText}>{children}</span>
    </div>
  );
}

function Review({
  panel,
  keep,
  retry,
  undo,
}: {
  panel: Extract<NonNullable<AiEdit['panel']>, { kind: 'review' }>;
  keep: () => void;
  retry: () => void;
  undo: () => void;
}) {
  const { t } = useTranslation();
  const [diff, setDiff] = useState(false);
  const action = t(`composer.aiEdit.actions.${panel.action}`);
  return (
    <>
      <div className={css.Row}>
        <Status>
          {t(
            panel.selection ? 'composer.aiEdit.selectionApplied' : 'composer.aiEdit.draftApplied',
            { action }
          )}
        </Status>
        <div className={css.Actions}>
          <KitButton
            size="sm"
            pill
            tone={diff ? 'primary' : 'neutral'}
            fill={diff ? 'Soft' : 'None'}
            className={css.ActionButton}
            aria-expanded={diff}
            onClick={() => setDiff((open) => !open)}
          >
            {t('composer.aiEdit.diff')}
          </KitButton>
          <KitButton size="sm" pill fill="None" className={css.ActionButton} onClick={retry}>
            {t('composer.aiEdit.retry')}
          </KitButton>
          <KitButton size="sm" pill fill="None" className={css.ActionButton} onClick={undo}>
            {t('composer.aiEdit.undo')}
          </KitButton>
          <KitButton size="sm" pill tone="primary" className={css.ActionButton} onClick={keep}>
            {t('composer.aiEdit.keep')}
          </KitButton>
        </div>
      </div>
      {diff && (
        <div className={css.Diff} role="region" aria-label={t('composer.aiEdit.diff')}>
          {wordDiff(panel.before, panel.after).map(({ kind, text }, index) => {
            if (kind === 'removed')
              return (
                <del key={index} className={css.Removed}>
                  {text}
                </del>
              );
            if (kind === 'added')
              return (
                <ins key={index} className={css.Added}>
                  {text}
                </ins>
              );
            return text;
          })}
        </div>
      )}
    </>
  );
}

export function ComposerAiEdit({
  ai,
  phone,
  floating = false,
  hasFloatingUploadBoard = false,
}: {
  ai: AiEdit;
  phone: boolean;
  floating?: boolean;
  hasFloatingUploadBoard?: boolean;
}) {
  const { t } = useTranslation();
  const prompt = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const focusPrompt = useCallback((node: HTMLInputElement | null) => {
    prompt.current = node;
    focusInput(node);
  }, []);
  const { panel } = ai;
  if (!panel || floating !== ('floating' in panel && panel.floating)) return null;
  // Dock without replacing the status node: errors may wrap, and uploads need their own space.
  const floatStatus = floating && panel.kind !== 'error' && !hasFloatingUploadBoard;
  const run = () => {
    const instruction = prompt.current?.value.trim();
    ai.submit(instruction ? 'custom' : 'fix', instruction);
  };
  const voiceLabel = t('composer.aiEdit.actions.voice');
  return (
    // This group handles Escape from its focused children; the group itself is not a tab stop.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className={classNames(
        floatStatus ? css.PhoneSelection : css.Docked,
        (floating || phone) && css.Phone,
        panel.kind === 'prompt' && css.Prompt
      )}
      role="group"
      aria-label={t('composer.aiEdit.actions.custom')}
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKey(event.nativeEvent)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          ai.close();
        } else if (
          panel.kind === 'review' &&
          !event.shiftKey &&
          matchesHotkey('mod+z', event) &&
          !(
            event.target instanceof Element &&
            event.target.closest('input, textarea, [contenteditable="true"]')
          )
        ) {
          event.preventDefault();
          event.stopPropagation();
          ai.undo();
        } else if (
          event.key === 'Enter' &&
          !event.repeat &&
          panel.kind === 'prompt' &&
          event.target === prompt.current
        ) {
          event.preventDefault();
          run();
        }
      }}
    >
      {panel.kind === 'prompt' ? (
        <>
          <div className={css.Command}>
            <div className={css.InputWrap}>
              <TextField
                ref={focusPrompt}
                ariaLabel={t('composer.aiEdit.placeholder')}
                placeholder={t('composer.aiEdit.placeholder')}
                aria-invalid={panel.problem === 'instructionLimit' || undefined}
                data-invalid={panel.problem === 'instructionLimit' ? '' : undefined}
                before={
                  <IconSparkles className={css.AccentIcon} size={15} stroke={1.7} aria-hidden />
                }
              />
            </div>
            <div className={css.CommandActions}>
              {ai.showVoice && (
                <IconButton
                  type="button"
                  size="300"
                  radii="Pill"
                  variant="SurfaceVariant"
                  className={css.IconAction}
                  title={voiceLabel}
                  aria-label={voiceLabel}
                  onClick={ai.speak}
                >
                  <Icon size="100" src={Icons.Mic} aria-hidden />
                </IconButton>
              )}
              <KitButton tone="primary" size="sm" pill className={css.ActionButton} onClick={run}>
                {t('composer.aiEdit.run')}
              </KitButton>
              <IconButton
                type="button"
                size="300"
                radii="Pill"
                variant="SurfaceVariant"
                className={css.IconAction}
                aria-label={t('composer.aiEdit.close')}
                onClick={ai.close}
              >
                <Icon size="100" src={Icons.Cross} aria-hidden />
              </IconButton>
            </div>
          </div>
          <div className={css.Presets}>
            <KitButton
              size="sm"
              pill
              fill="Soft"
              className={css.PresetChip}
              before={<IconSparkles size={12} stroke={1.8} aria-hidden />}
              onClick={() => ai.submit('fix')}
            >
              {t('composer.aiEdit.actions.fix')}
            </KitButton>
            {(Object.keys(presets) as Array<keyof typeof presets>).map((key) => (
              <KitButton
                key={key}
                size="sm"
                pill
                fill="Soft"
                className={css.PresetChip}
                onClick={() => ai.submit(key, presets[key])}
              >
                {t(`composer.aiEdit.actions.${key}`)}
              </KitButton>
            ))}
            <span className={css.Scope}>
              {t(panel.selection ? 'composer.aiEdit.selection' : 'composer.aiEdit.draft')}
            </span>
          </div>
          {panel.problem && (
            <div className={css.Validation} role="alert">
              {t(`composer.aiEdit.problems.${panel.problem}`)}
            </div>
          )}
        </>
      ) : panel.kind === 'review' ? (
        <Review panel={panel} retry={ai.retry} undo={ai.undo} keep={ai.close} />
      ) : (
        <div className={css.Row}>
          <Status error={panel.kind === 'error'} listening={panel.kind === 'listening'}>
            {panel.kind === 'error'
              ? t(`composer.aiEdit.problems.${panel.problem}`)
              : t(`composer.aiEdit.${panel.kind}`)}
          </Status>
          <div className={css.Actions}>
            <KitButton
              size="sm"
              pill
              fill="None"
              className={css.ActionButton}
              ref={cancel}
              onClick={ai.close}
            >
              {t(panel.kind === 'error' ? 'composer.aiEdit.dismiss' : 'composer.aiEdit.cancel')}
            </KitButton>
            {panel.kind === 'listening' && (
              <KitButton
                size="sm"
                pill
                tone="primary"
                className={css.ActionButton}
                ref={focusInput}
                onClick={() => {
                  cancel.current?.focus();
                  ai.applyVoice();
                }}
              >
                {t('composer.aiEdit.apply')}
              </KitButton>
            )}
            {panel.kind === 'error' && panel.retry && (
              <KitButton size="sm" pill fill="Soft" className={css.ActionButton} onClick={ai.retry}>
                {t('composer.aiEdit.retry')}
              </KitButton>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
