import { Icon, Icons } from 'folds';
import { mergeRefs } from 'react-aria/mergeRefs';
import { useTranslation } from 'react-i18next';
import { stopPropagation } from '../../lib/keyboard';
import { settingsAtom } from '../../preferences/settings';
import { useSetting } from '../../preferences/useSetting';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import { PickerPopover, usePicker } from '../../ui/kit/PickerPopover';
import { MenuEntry, MenuGroup } from '../../ui/MenuEntry';
import { MID_TURN_CHOICES } from '../../ui/midTurnChoices';
import { ScrollableMenuRows } from '../../ui/ScrollableMenu.css';
import * as css from './SteeredSeam.css';

const focusFirstMode = (panel: HTMLDivElement): boolean => {
  const first = panel.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
  first?.focus({ preventScroll: true });
  return !!first;
};

function SteeredSeamSettings() {
  const { t } = useTranslation();
  const [mode, setMode] = useSetting(settingsAtom, 'midTurnSend');
  const { triggerProps, popoverProps, toggle } = usePicker('menu');
  const { open, close } = popoverProps;
  const label = t('composer.midTurn.settingTitle');

  return (
    <PickerPopover
      {...popoverProps}
      position="Top"
      label={label}
      panelClassName={css.ModeMenu}
      focusOnOpen={focusFirstMode}
      onKeyDown={(event) => {
        // A portal bubbles through the row before the native trap sees Escape.
        if (event.key === 'Escape' && stopPropagation(event)) close();
      }}
      trigger={
        <IconTooltip label={label} hidden={open}>
          {(tooltipRef) => (
            <IconButton
              {...triggerProps}
              ref={mergeRefs<HTMLButtonElement>(tooltipRef, triggerProps.ref)}
              className={css.Pencil}
              size="300"
              radii="300"
              aria-label={label}
              data-message-hold-ignore=""
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={(event) => {
                event.stopPropagation();
                toggle();
              }}
            >
              <Icon size="50" src={Icons.Pencil} aria-hidden />
            </IconButton>
          )}
        </IconTooltip>
      }
    >
      <div className={ScrollableMenuRows}>
        <MenuGroup label={label}>
          {MID_TURN_CHOICES.map((choice) => (
            <MenuEntry
              key={choice.mode}
              role="menuitemradio"
              aria-checked={mode === choice.mode}
              fill={mode === choice.mode ? 'Soft' : 'None'}
              label={t(choice.label)}
              description={t(choice.hint)}
              after={
                mode === choice.mode ? <Icon size="50" src={Icons.Check} aria-hidden /> : undefined
              }
              onSelect={(event) => {
                event.stopPropagation();
                setMode(choice.mode);
                close();
              }}
            />
          ))}
        </MenuGroup>
      </div>
    </PickerPopover>
  );
}

export function SteeredSeam({ readOnly }: { readOnly: boolean }) {
  const { t } = useTranslation();
  return (
    <div className={css.Seam} data-steered-seam="">
      <Icon
        className={css.Icon}
        src={Icons.ArrowGoRight}
        size="50"
        data-directional="true"
        aria-hidden
      />
      <span>{t('mindroomUi.messages.midTurn.steeredSeam')}</span>
      {!readOnly && <SteeredSeamSettings />}
      <span className={css.Rule} aria-hidden />
    </div>
  );
}
