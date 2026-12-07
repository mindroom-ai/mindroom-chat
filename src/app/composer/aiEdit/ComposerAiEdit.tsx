import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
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
import { isComposingKey } from '../../shortcuts/shortcuts';
import { ComposerIconButton } from '../RoomInput.css';
import { presets, type useComposerAiEdit } from './useComposerAiEdit';
import { wordDiff } from './wordDiff';
import * as css from './ComposerAiEdit.css';

type AiEdit = ReturnType<typeof useComposerAiEdit>;
const keepSelection = (event: MouseEvent) => event.preventDefault();
function Action(props: ComponentProps<typeof Button>) {
  return <Button {...props} type="button" size="300" className={css.Action} />;
}
const focusInput = (node: HTMLInputElement | HTMLButtonElement | null) => node?.focus();
const clamp = (value: number, size: number, limit: number) =>
  Math.max(0, Math.min(value, limit - size));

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
    if (phone || !container || !element) return undefined;
    const place = () => {
      element.style.visibility = 'hidden';
      try {
        const rect = ReactEditor.toDOMRange(editor, range).getBoundingClientRect();
        const bounds = container.getBoundingClientRect();
        if (rect.bottom < bounds.top || rect.top > bounds.bottom || (!rect.width && !rect.height))
          return;
        const { offsetWidth: w, offsetHeight: h } = element;
        const x = clamp((rect.left + rect.right - w) / 2 - bounds.left, w, bounds.width);
        const above = rect.top - bounds.top - h - 4;
        const y = clamp(above >= 0 ? above : rect.bottom - bounds.top + 4, h, bounds.height);
        const origin = getComputedStyle(container).direction === 'rtl' ? bounds.width - w : 0;
        element.style.transform = `translate(${x - origin}px, ${y}px)`;
        element.style.visibility = 'visible';
      } catch {
        // Slate may be replacing DOM nodes during a draft change.
      }
    };
    place();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    resize?.observe(container);
    resize?.observe(element);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize?.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [editor, phone, range, root]);
  return (
    <div
      ref={pill}
      className={classNames(css.Bar, css.Row, !phone && css.Floating)}
      role="group"
      aria-label={t('composer.aiEdit.selection')}
    >
      <Action variant="Primary" onMouseDown={keepSelection} onClick={() => ai.submit('fix')}>
        <IconSparkles size={16} aria-hidden /> {t('composer.aiEdit.actions.fix')}
      </Action>
      {ai.showVoice && (
        <Action onMouseDown={keepSelection} onClick={ai.speak}>
          <Icon size="100" src={Icons.Mic} /> {t('composer.aiEdit.actions.voice')}
        </Action>
      )}
      <Action onMouseDown={keepSelection} onClick={() => ai.open(true)}>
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
    <IconTooltip label={label} position="Top" shortcut="palette">
      {(ref) => (
        <IconButton
          ref={ref}
          type="button"
          size="300"
          radii="300"
          className={ComposerIconButton}
          aria-label={label}
          {...shortcutAttributes('palette')}
          onMouseDown={keepSelection}
          onClick={() => ai.open()}
        >
          <IconSparkles size={18} aria-hidden />
        </IconButton>
      )}
    </IconTooltip>
  );
}

function Review({
  panel,
  keep,
}: {
  panel: Extract<NonNullable<AiEdit['panel']>, { kind: 'review' }>;
  keep: () => void;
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
        <Action aria-expanded={diff} onClick={() => setDiff(!diff)}>
          {t('composer.aiEdit.diff')}
        </Action>
        <Action onClick={panel.retry}>{t('composer.aiEdit.retry')}</Action>
        <Action onClick={panel.undo}>{t('composer.aiEdit.undo')}</Action>
        <Action variant="Primary" onClick={keep}>
          {t('composer.aiEdit.keep')}
        </Action>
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
  const act = (action: () => void) => {
    ReactEditor.focus(editor);
    action();
  };
  const run = () => {
    const instruction = prompt.current?.value.trim();
    act(() => ai.submit(instruction ? 'custom' : 'fix', instruction));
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
        } else if (event.key === 'Enter' && !event.repeat) {
          if (panel.kind === 'prompt' && event.target === prompt.current) {
            event.preventDefault();
            run();
          } else if (panel.kind === 'listening') {
            event.preventDefault();
            act(panel.apply);
          }
        }
      }}
    >
      {panel.kind === 'prompt' ? (
        <>
          <div className={css.Row}>
            <Text size="T200" className={css.Status}>
              {t(panel.selection ? 'composer.aiEdit.selection' : 'composer.aiEdit.draft')}
            </Text>
            <Action variant="Primary" onClick={() => act(() => ai.submit('fix'))}>
              {t('composer.aiEdit.actions.fix')}
            </Action>
            <div className={css.Field}>
              <input
                ref={focusPrompt}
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
            <Action onClick={run}>{t('composer.aiEdit.run')}</Action>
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
              <Action key={key} onClick={() => act(() => ai.submit(key, presets[key]))}>
                {t(`composer.aiEdit.actions.${key}`)}
              </Action>
            ))}
          </div>
        </>
      ) : panel.kind === 'review' ? (
        <Review panel={{ ...panel, retry: () => act(panel.retry) }} keep={ai.close} />
      ) : (
        <div className={css.Row}>
          {panel.kind === 'listening' && <span className={css.Listening} aria-hidden />}
          <Text size="T300" role={panel.kind === 'error' ? 'alert' : 'status'}>
            {panel.kind === 'error'
              ? t(`composer.aiEdit.problems.${panel.problem}`)
              : t(`composer.aiEdit.${panel.kind}`)}
          </Text>
          <Action onClick={ai.close}>
            {t(panel.kind === 'error' ? 'composer.aiEdit.dismiss' : 'composer.aiEdit.cancel')}
          </Action>
          {panel.kind === 'listening' && (
            <Action ref={focusInput} variant="Primary" onClick={() => act(panel.apply)}>
              {t('composer.aiEdit.apply')}
            </Action>
          )}
          {panel.kind === 'error' && panel.retry && (
            <Action onClick={panel.retry}>{t('composer.aiEdit.retry')}</Action>
          )}
        </div>
      )}
    </div>
  );
}
