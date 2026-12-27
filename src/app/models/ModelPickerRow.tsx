import { IconCheck, IconChevronRight, IconRotateClockwise } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { isComposingKey } from '../lib/keyboard';
import { MenuItem } from '../ui/glass/GlassPrimitives';
import { ownDirectionLine } from '../ui/directional';
import type { ModelCatalogEntry } from './modelProtocol';
import { ModelIcon } from './ModelIcon';
import type { DefaultWords } from './ModelPickerPanel';
import * as css from './ModelPicker.css';

/** A model's display name is opaque; keep the catalog's provider and ID beside it. */
export function ModelIdentity({
  model,
  featured,
  grouped,
  detailId,
}: {
  model: ModelCatalogEntry;
  featured?: boolean;
  grouped?: boolean;
  detailId: string;
}) {
  return (
    <>
      <span className={css.OptionIcon} data-provider={model.provider} aria-hidden>
        <ModelIcon
          provider={model.provider}
          id={model.id}
          iconUrl={model.icon_url}
          size={featured ? 24 : 20}
        />
      </span>
      <span className={css.OptionText}>
        <span className={css.OptionTitle} {...ownDirectionLine}>
          {model.display_name}
        </span>
        <span id={detailId} className={css.OptionDetail}>
          <span className={grouped ? css.VisuallyHidden : undefined}>
            <bdi>{model.provider}</bdi> ·
          </span>{' '}
          <bdi>{model.id}</bdi>
        </span>
      </span>
    </>
  );
}

export function ModelPickerRow({
  id,
  model,
  defaults,
  featured,
  selected,
  checked,
  mark,
  disabled,
  active,
  activationHint,
  onSelect,
  onFocus,
  effort,
}: {
  id: string;
  model: ModelCatalogEntry | null;
  defaults: DefaultWords;
  featured: boolean;
  selected: boolean;
  checked: boolean;
  mark?: 'current' | 'selected';
  disabled: boolean;
  active: boolean;
  activationHint?: 'pinModel' | 'useModelDefault';
  onSelect: () => void;
  onFocus: () => void;
  effort?: { shortcut: string; onOpen: () => void };
}) {
  const { t } = useTranslation();
  const description = activationHint
    ? t(`mindroomUi.models.modelPicker.${activationHint}`)
    : undefined;
  return (
    <div id={id} role="row" aria-selected={selected} className={css.Row} onFocus={onFocus}>
      <div role="gridcell" aria-colspan={effort ? undefined : 2} className={css.MainCell}>
        <MenuItem
          size="300"
          variant="Surface"
          radii="300"
          className={featured ? `${css.Option} ${css.Featured}` : css.Option}
          aria-current={model && checked ? 'true' : undefined}
          aria-disabled={disabled}
          aria-keyshortcuts={effort?.shortcut}
          aria-description={description}
          title={description}
          tabIndex={-1}
          data-active={active}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onSelect}
        >
          {model ? (
            <ModelIdentity
              model={model}
              featured={featured}
              grouped={!featured}
              detailId={`${id}-detail`}
            />
          ) : (
            <>
              <IconRotateClockwise className={css.DefaultIcon} size={18} aria-hidden />
              <span className={css.OptionText}>
                <span className={css.OptionTitle}>{defaults.label}</span>
                {defaults.agents && <span className={css.OptionDetail}>{defaults.agents}</span>}
                <span className={css.OptionDetail}>{defaults.description}</span>
              </span>
            </>
          )}
          {(checked || mark === 'selected') && (
            <span className={css.CurrentMark}>
              <IconCheck size={16} aria-hidden />
              {mark && t(`mindroomUi.models.modelPicker.${mark}`)}
            </span>
          )}
        </MenuItem>
      </div>
      {effort && model && (
        <div role="gridcell" className={css.EffortCell}>
          <MenuItem
            size="300"
            variant="Surface"
            radii="300"
            id={`${id}-action`}
            className={css.EffortAction}
            aria-label={t('mindroomUi.models.modelPicker.effortFor', { model: model.display_name })}
            aria-describedby={`${id}-detail`}
            aria-disabled={disabled}
            aria-keyshortcuts={effort.shortcut}
            tabIndex={active ? 0 : -1}
            // Focusing a clipped row on press can scroll the action away before mouse-up.
            onMouseDown={(event) => event.preventDefault()}
            onClick={effort.onOpen}
            onKeyDown={(event) => {
              if (disabled || event.key !== effort.shortcut || isComposingKey(event)) return;
              event.preventDefault();
              effort.onOpen();
            }}
          >
            {t('mindroomUi.models.modelPicker.effort')}
            <IconChevronRight className={css.Mirrored} size={16} aria-hidden />
          </MenuItem>
        </div>
      )}
    </div>
  );
}
