import { useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Icon, Icons, type RectCords } from 'folds';
import { useTranslation } from 'react-i18next';
import { stopPropagation } from '../../lib/keyboard';
import { settingsAtom } from '../../preferences/settings';
import { useSetting } from '../../preferences/useSetting';
import { PopOut } from '../../ui/directional';
import { IconButton, Menu } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import { MenuEntry, MenuGroup } from '../../ui/MenuEntry';
import { MID_TURN_CHOICES } from '../../ui/midTurnChoices';
import { ScrollableMenuRows } from '../../ui/ScrollableMenu.css';
import * as css from './SteeredSeam.css';

function SteeredSeamSettings() {
  const { t } = useTranslation();
  const [mode, setMode] = useSetting(settingsAtom, 'midTurnSend');
  const [anchor, setAnchor] = useState<RectCords>();
  const opener = useRef<HTMLButtonElement>(null);
  const label = t('composer.midTurn.settingTitle');
  const close = () => setAnchor(undefined);

  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="Start"
      offset={4}
      content={
        <FocusTrap
          focusTrapOptions={{
            onDeactivate: close,
            escapeDeactivates: stopPropagation,
            clickOutsideDeactivates: true,
            setReturnFocus: () => opener.current ?? false,
          }}
        >
          <Menu
            role="menu"
            aria-label={label}
            className={css.ModeMenu}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                if (!stopPropagation(event)) return;
                event.preventDefault();
                close();
              } else {
                event.stopPropagation();
              }
            }}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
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
                      mode === choice.mode ? (
                        <Icon size="50" src={Icons.Check} aria-hidden />
                      ) : undefined
                    }
                    onSelect={() => {
                      setMode(choice.mode);
                      close();
                    }}
                  />
                ))}
              </MenuGroup>
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      <IconTooltip label={label} hidden={anchor !== undefined}>
        {(triggerRef) => (
          <IconButton
            ref={triggerRef}
            type="button"
            className={css.Pencil}
            size="300"
            radii="300"
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={anchor !== undefined}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              opener.current = event.currentTarget;
              setAnchor(anchor ? undefined : event.currentTarget.getBoundingClientRect());
            }}
          >
            <Icon size="50" src={Icons.Pencil} aria-hidden />
          </IconButton>
        )}
      </IconTooltip>
    </PopOut>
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
