import { IconCheck, IconChevronLeft } from '@tabler/icons-react';
import { useLayoutEffect, useRef, type KeyboardEventHandler, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { isComposingKey } from '../lib/keyboard';
import { documentIsRightToLeft } from '../ui/directional';
import { IconButton, MenuItem } from '../ui/glass/GlassPrimitives';
import { EffortGlyph, effortBars } from './EffortGlyph';
import type { ModelCatalogEntry, ReasoningLevel } from './modelProtocol';
import * as css from './ModelPicker.css';

type EffortChoicesProps = {
  model: ModelCatalogEntry;
  active?: ReasoningLevel;
  disabled: boolean;
  describedBy: string;
  onPick: (level: ReasoningLevel) => void;
};

const entryChoice = (group: HTMLElement | null) =>
  group?.querySelector<HTMLButtonElement>('button[data-entry]');

/** The current model gets a segmented bar; a model's subview uses the same choices as rows. */
export function EffortChoices({
  model,
  active,
  disabled,
  describedBy,
  onPick,
  vertical = false,
}: EffortChoicesProps & {
  vertical?: boolean;
}) {
  const { t } = useTranslation();
  const groupRef = useRef<HTMLDivElement>(null);
  const levels = model.reasoning_levels ?? [];
  const entry = active && levels.includes(active) ? active : model.reasoning_default;

  useLayoutEffect(() => {
    if (vertical && document.activeElement === document.body)
      entryChoice(groupRef.current)?.focus();
  });

  const handleKeyDown: KeyboardEventHandler<HTMLDivElement> = (event) => {
    const composing = isComposingKey(event);
    if ((event.key === 'Enter' || event.key === ' ') && (event.repeat || composing)) {
      event.preventDefault();
      return;
    }
    if (composing) return;
    const rtl = documentIsRightToLeft();
    const forward = vertical ? 'ArrowDown' : rtl ? 'ArrowLeft' : 'ArrowRight';
    const backward = vertical ? 'ArrowUp' : rtl ? 'ArrowRight' : 'ArrowLeft';
    if (event.key !== forward && event.key !== backward) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = buttons.findIndex((button) => button === event.target);
    event.preventDefault();
    buttons[index + (event.key === forward ? 1 : -1)]?.focus();
  };

  return (
    <div
      ref={groupRef}
      role={vertical ? 'radiogroup' : 'group'}
      aria-label={t('mindroomUi.models.modelPicker.effortFor', { model: model.display_name })}
      aria-describedby={describedBy}
      className={vertical ? css.EffortLevels : css.EffortSegments}
      onKeyDown={handleKeyDown}
    >
      {levels.map((level) => {
        const label = t(`mindroomUi.models.modelPicker.levels.${level}`);
        const isDefault = level === model.reasoning_default;
        const checked = level === active;
        const bars = effortBars(levels, level);
        return (
          <MenuItem
            key={level}
            size="300"
            variant="Surface"
            radii="300"
            role={vertical ? 'radio' : undefined}
            aria-checked={vertical ? checked : undefined}
            aria-pressed={!vertical ? checked : undefined}
            aria-label={
              isDefault
                ? t('mindroomUi.models.modelPicker.levelIsDefault', { level: label })
                : label
            }
            aria-disabled={disabled}
            data-entry={level === entry ? '' : undefined}
            tabIndex={vertical && level !== entry ? -1 : 0}
            className={vertical ? css.EffortLevel : css.EffortSegment}
            onClick={() => !disabled && onPick(level)}
          >
            {bars.count > 0 && <EffortGlyph {...bars} />}
            <span className={vertical ? css.EffortLabel : undefined}>{label}</span>
            {vertical && isDefault && (
              <span className={css.EffortDefault}>
                {t('mindroomUi.models.modelPicker.defaultLevel')}
              </span>
            )}
            {vertical && checked && <IconCheck className={css.Check} size={16} aria-hidden />}
          </MenuItem>
        );
      })}
    </div>
  );
}

export function EffortHeading({ back, children }: { back: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className={css.EffortHeading}>
      <IconButton
        variant="Surface"
        radii="300"
        size="400"
        className={css.Back}
        aria-label={t('mindroomUi.models.modelPicker.back')}
        onClick={back}
      >
        <IconChevronLeft className={css.Mirrored} size={20} aria-hidden />
      </IconButton>
      {children}
    </div>
  );
}
