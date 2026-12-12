import { useTranslation } from 'react-i18next';
import { Icons, type IconSrc, type RectCords } from 'folds';
import { MenuEntry } from '../ui/MenuEntry';
import { useDebugMode } from '../diagnostics/useDebugMode';
import { ComposerMenuButton } from './ComposerMenuButton';
import { pollComposerStrings } from './polls/strings';
import * as css from './RoomInput.css';

export type ComposerExtraVoiceAction = {
  label: string;
  icon: IconSrc;
  disabled?: boolean;
  onSelect: () => void;
};

type ComposerActionsMenuProps = {
  formattingOpen: boolean;
  onAttach(): void;
  /** Stages this device's diagnostics as a file; offered while debug mode is on. */
  onAttachAppLogs(): void;
  onToggleFormatting(): void;
  /** Opens the emoji board at the given place, the "More actions" button. */
  onEmoji(anchor: RectCords): void;
  /** Opens the poll editor in this composer's destination. */
  onCreatePoll?: () => void;
  /** Alternate voice action on phones when dictation is available. */
  voiceAction?: ComposerExtraVoiceAction;
};

/**
 * The phone composer's "More actions" button and its menu: Attach files, Formatting and Emoji,
 * the controls a phone row has no room for, and Attach app logs while debug mode is on.
 */
export function ComposerActionsMenu({
  formattingOpen,
  onAttach,
  onAttachAppLogs,
  onToggleFormatting,
  onEmoji,
  onCreatePoll,
  voiceAction,
}: ComposerActionsMenuProps) {
  const { t } = useTranslation();
  const debugMode = useDebugMode();

  return (
    <ComposerMenuButton label={t('composer.moreActions')} icon={Icons.PlusCircle}>
      {({ choose, chooseAt }) => (
        <>
          <MenuEntry
            role="menuitem"
            className={css.ComposerMenuItem}
            label={t('composer.attach')}
            icon={Icons.Attachment}
            onSelect={choose(onAttach)}
          />
          {debugMode && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={t('composer.attachAppLogs')}
              icon={Icons.File}
              onSelect={choose(onAttachAppLogs)}
            />
          )}
          {onCreatePoll && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={pollComposerStrings.createButton}
              icon={Icons.UnorderList}
              onSelect={choose(onCreatePoll)}
            />
          )}
          <MenuEntry
            role="menuitemcheckbox"
            aria-checked={formattingOpen}
            className={css.ComposerMenuItem}
            label={t('composer.formatting')}
            icon={Icons.Text}
            onSelect={choose(onToggleFormatting)}
          />
          {voiceAction && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={voiceAction.label}
              icon={voiceAction.icon}
              disabled={voiceAction.disabled}
              onSelect={choose(voiceAction.onSelect)}
            />
          )}
          <MenuEntry
            role="menuitem"
            className={css.ComposerMenuItem}
            label={t('composer.emoji')}
            icon={Icons.Smile}
            onSelect={chooseAt(onEmoji)}
          />
        </>
      )}
    </ComposerMenuButton>
  );
}
