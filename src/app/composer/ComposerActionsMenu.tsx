import { useTranslation } from 'react-i18next';
import { Icons, type IconSrc, type RectCords } from 'folds';
import type { RefObject } from 'react';
import type { Editor } from 'slate';
import type { ShortcutId } from '../shortcuts/shortcuts';
import { MenuEntry } from '../ui/MenuEntry';
import { useDebugMode } from '../diagnostics/useDebugMode';
import { ComposerMenuButton } from './ComposerMenuButton';
import * as css from './RoomInput.css';

export type ComposerExtraVoiceAction = {
  label: string;
  icon: IconSrc;
  disabled?: boolean;
  shortcut?: ShortcutId;
  onSelect: () => void | boolean;
  afterClose?: (clickCount: number) => void;
};

type ComposerActionsMenuProps = {
  icon?: IconSrc;
  editorOnTriggerDismiss?: Editor;
  triggerButtonRef?: RefObject<HTMLButtonElement | null>;
  formattingOpen?: boolean;
  onAttach(): void;
  /** Stages this device's diagnostics as a file; offered while debug mode is on. */
  onAttachAppLogs(): void;
  onToggleFormatting?: () => void;
  /** Opens the emoji board at the given place, the "More actions" button. */
  onEmoji?: (anchor: RectCords) => void;
  /** Opens the poll editor in this composer's destination. */
  onCreatePoll?: () => void;
  /** Voice action when voice recording is not a standalone button. */
  voiceAction?: ComposerExtraVoiceAction;
};

/**
 * The conversation composer's attachment and action menu. Phones also shelve Formatting and
 * Emoji here to leave more room for text.
 */
export function ComposerActionsMenu({
  icon = Icons.PlusCircle,
  editorOnTriggerDismiss,
  triggerButtonRef,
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
    <ComposerMenuButton
      label={t('composer.moreActions')}
      icon={icon}
      editorOnTriggerDismiss={editorOnTriggerDismiss}
      triggerButtonRef={triggerButtonRef}
    >
      {({ choose, chooseAt }) => (
        <>
          <MenuEntry
            role="menuitem"
            className={css.ComposerMenuItem}
            label={t('composer.attach')}
            icon={Icons.Attachment}
            onSelect={choose(onAttach, { restoreTriggerFocus: !!editorOnTriggerDismiss })}
          />
          {debugMode && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={t('composer.attachAppLogs')}
              icon={Icons.File}
              onSelect={choose(onAttachAppLogs, { restoreTriggerFocus: !!editorOnTriggerDismiss })}
            />
          )}
          {onCreatePoll && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={t('featureUi.polls.createTitle')}
              icon={Icons.UnorderList}
              onSelect={choose(onCreatePoll)}
            />
          )}
          {onToggleFormatting && (
            <MenuEntry
              role="menuitemcheckbox"
              aria-checked={formattingOpen ?? false}
              className={css.ComposerMenuItem}
              label={t('composer.formatting')}
              icon={Icons.Text}
              onSelect={choose(onToggleFormatting)}
            />
          )}
          {voiceAction && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={voiceAction.label}
              icon={voiceAction.icon}
              disabled={voiceAction.disabled}
              shortcut={voiceAction.shortcut}
              onSelect={choose(voiceAction.onSelect, {
                afterClose: voiceAction.afterClose,
              })}
            />
          )}
          {onEmoji && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={t('composer.emoji')}
              icon={Icons.Smile}
              onSelect={chooseAt(onEmoji)}
            />
          )}
        </>
      )}
    </ComposerMenuButton>
  );
}
