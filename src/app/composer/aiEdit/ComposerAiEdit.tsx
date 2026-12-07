import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react';
import { Button, Icon, Icons, Text } from 'folds';
import { IconSparkles } from '@tabler/icons-react';
import { ReactEditor } from 'slate-react';
import type { Editor, Range } from 'slate';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import { shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { isComposingKey, matchesHotkey } from '../../shortcuts/shortcuts';
import { ComposerIconButton } from '../RoomInput.css';
import { presets, type useComposerAiEdit } from './useComposerAiEdit';
import { wordDiff } from './wordDiff';
import * as css from './ComposerAiEdit.css';

type AiEdit = ReturnType<typeof useComposerAiEdit>;
const keepSelection = (event: { preventDefault(): void }) => event.preventDefault();
function Action(props: ComponentProps<typeof Button>) {
  return (
    <Button
      variant="Secondary"
      fill="Soft"
      {...props}
      type="button"
      size="300"
      className={css.Action}
    />
  );
}
const focusInput = (node: HTMLInputElement | HTMLButtonElement | null) => node?.focus();
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

function SelectionPill({
  ai,
  editor,
  root,
  range,
  phone,
}: {
  ai: AiEdit;
  editor: Editor;
  root: RefObject<HTMLDivElement | null>;
  range: Range;
  phone: boolean;
}) {
  const { t } = useTranslation();
  const pill = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = root.current;
    const element = pill.current;
    if (!element) return undefined;
    const clearPlacement = () => {
      element.style.transform = '';
      element.style.visibility = '';
      element.style.maxInlineSize = '';
    };
    if (phone || !container) {
      clearPlacement();
      return undefined;
    }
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
        const above = visibleTop - h - 4;
        const y = above >= top ? above : visibleBottom + 4;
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
      clearPlacement();
    };
  }, [editor, phone, range, root]);
  return (
    <div
      ref={pill}
      className={classNames(css.Bar, css.Row, !phone && css.Floating)}
      role="group"
      aria-label={t('composer.aiEdit.selection')}
    >
      <Action
        variant="Primary"
        fill="Solid"
        onPointerDown={keepSelection}
        onMouseDown={keepSelection}
        onClick={() => ai.submit('fix')}
      >
        <IconSparkles size={16} aria-hidden /> {t('composer.aiEdit.actions.fix')}
      </Action>
      {ai.showVoice && (
        <Action onPointerDown={keepSelection} onMouseDown={keepSelection} onClick={ai.speak}>
          <Icon size="100" src={Icons.Mic} /> {t('composer.aiEdit.actions.voice')}
        </Action>
      )}
      <Action
        onPointerDown={keepSelection}
        onMouseDown={keepSelection}
        onClick={() => ai.open(true)}
      >
        {t('composer.aiEdit.prompt')}
      </Action>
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
          <IconSparkles className={css.SparkleIcon} aria-hidden />
        </IconButton>
      )}
    </IconTooltip>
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
        <Text size="T200" role="status" className={css.Status}>
          {t(
            panel.selection ? 'composer.aiEdit.selectionApplied' : 'composer.aiEdit.draftApplied',
            { action }
          )}
        </Text>
        <div className={css.ReviewActions}>
          <Action
            variant={diff ? 'Primary' : 'Secondary'}
            aria-expanded={diff}
            onClick={() => setDiff(!diff)}
          >
            {t('composer.aiEdit.diff')}
          </Action>
          <Action onClick={retry}>{t('composer.aiEdit.retry')}</Action>
          <Action onClick={undo}>{t('composer.aiEdit.undo')}</Action>
          <Action variant="Primary" fill="Solid" onClick={keep}>
            {t('composer.aiEdit.keep')}
          </Action>
        </div>
      </div>
      {diff && (
        <Text
          as="div"
          size="T300"
          className={css.Diff}
          role="region"
          aria-label={t('composer.aiEdit.diff')}
        >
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
        </Text>
      )}
    </>
  );
}

export function ComposerAiEdit({
  ai,
  editor,
  root,
  phone,
}: {
  ai: AiEdit;
  editor: Editor;
  root: RefObject<HTMLDivElement | null>;
  phone: boolean;
}) {
  const { t } = useTranslation();
  const prompt = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const focusPrompt = useCallback((node: HTMLInputElement | null) => {
    prompt.current = node;
    focusInput(node);
  }, []);
  const { panel } = ai;
  if (!panel)
    return (
      ai.selection && (
        <SelectionPill ai={ai} editor={editor} root={root} range={ai.selection} phone={phone} />
      )
    );
  const run = () => {
    const instruction = prompt.current?.value.trim();
    ai.submit(instruction ? 'custom' : 'fix', instruction);
  };
  const voiceLabel = t('composer.aiEdit.actions.voice');
  return (
    // This group handles Escape from its focused children; the group itself is not a tab stop.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className={css.Bar}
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
          <div className={css.Row}>
            <Text size="T200" className={css.Status}>
              {t(panel.selection ? 'composer.aiEdit.selection' : 'composer.aiEdit.draft')}
            </Text>
            <Action onClick={() => ai.submit('fix')}>{t('composer.aiEdit.actions.fix')}</Action>
            <div className={css.Field}>
              <input
                ref={focusPrompt}
                aria-invalid={panel.problem === 'instructionLimit' || undefined}
                className={css.Input}
                aria-label={t('composer.aiEdit.placeholder')}
                placeholder={t('composer.aiEdit.placeholder')}
              />
              {ai.showVoice && (
                <IconButton
                  type="button"
                  className={css.Action}
                  title={voiceLabel}
                  aria-label={voiceLabel}
                  size="300"
                  onClick={ai.speak}
                >
                  <Icon size="100" src={Icons.Mic} />
                </IconButton>
              )}
            </div>
            <Action variant="Primary" fill="Solid" onClick={run}>
              {t('composer.aiEdit.run')}
            </Action>
            <IconButton
              type="button"
              className={css.Action}
              size="300"
              aria-label={t('composer.aiEdit.close')}
              onClick={ai.close}
            >
              <Icon size="100" src={Icons.Cross} />
            </IconButton>
          </div>
          <div className={css.Row}>
            {(Object.keys(presets) as Array<keyof typeof presets>).map((key) => (
              <Action key={key} onClick={() => ai.submit(key, presets[key])}>
                {t(`composer.aiEdit.actions.${key}`)}
              </Action>
            ))}
          </div>
          {panel.problem && (
            <Text size="T300" role="alert">
              {t(`composer.aiEdit.problems.${panel.problem}`)}
            </Text>
          )}
        </>
      ) : panel.kind === 'review' ? (
        <Review panel={panel} retry={ai.retry} undo={ai.undo} keep={ai.close} />
      ) : (
        <div className={css.Row}>
          {panel.kind === 'listening' && <span className={css.Listening} aria-hidden />}
          <Text size="T300" role={panel.kind === 'error' ? 'alert' : 'status'}>
            {panel.kind === 'error'
              ? t(`composer.aiEdit.problems.${panel.problem}`)
              : t(`composer.aiEdit.${panel.kind}`)}
          </Text>
          <Action ref={cancel} onClick={ai.close}>
            {t(panel.kind === 'error' ? 'composer.aiEdit.dismiss' : 'composer.aiEdit.cancel')}
          </Action>
          {panel.kind === 'listening' && (
            <Action
              ref={focusInput}
              variant="Primary"
              fill="Solid"
              onClick={() => {
                cancel.current?.focus();
                ai.applyVoice();
              }}
            >
              {t('composer.aiEdit.apply')}
            </Action>
          )}
          {panel.kind === 'error' && panel.retry && (
            <Action onClick={ai.retry}>{t('composer.aiEdit.retry')}</Action>
          )}
        </div>
      )}
    </div>
  );
}
