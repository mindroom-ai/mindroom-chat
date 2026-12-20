import { useTranslation } from 'react-i18next';
import { Icons, type IconSrc, type RectCords } from 'folds';
import type { RefObject } from 'react';
import type { Editor } from 'slate';
import type { ShortcutId } from '../shortcuts/shortcuts';
import { MenuEntry } from '../ui/MenuEntry';
import { useDebugMode } from '../diagnostics/useDebugMode';
import { ComposerIconButton } from './ComposerIconButton';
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

type ConversationActions = {
  attachOnly?: false;
  editorOnTriggerDismiss?: Editor;
  triggerButtonRef?: RefObject<HTMLButtonElement | null>;
  placeAnchor?: (trigger: RectCords, clearance: number) => RectCords;
  formattingOpen?: boolean;
  onToggleFormatting?: () => void;
  /** Opens the emoji board at the given place, the "More actions" button. */
  onEmoji?: (anchor: RectCords) => void;
  /** Opens the poll editor in this composer's destination. */
  onCreatePoll?: () => void;
  /** Voice action when voice recording is not a standalone button. */
  voiceAction?: ComposerExtraVoiceAction;
};

type ComposerActionsMenuProps = {
  onAttach(): void;
  /** Stages this device's diagnostics as a file; offered while debug mode is on. */
  onAttachAppLogs(): void;
} & ({ attachOnly: true } | ConversationActions);

/**
 * Home opens the file picker directly unless debug mode adds the logs choice.
 * Conversations keep More actions, with Formatting and Emoji shelved there on phones.
 */
export function ComposerActionsMenu(props: ComposerActionsMenuProps) {
  const { t } = useTranslation();
  const debugMode = useDebugMode();
  const { attachOnly, onAttach, onAttachAppLogs } = props;

  if (attachOnly && !debugMode) {
    return (
      <ComposerIconButton label={t('composer.attach')} icon={Icons.PlusCircle} onPress={onAttach} />
    );
  }

  const {
    editorOnTriggerDismiss,
    triggerButtonRef,
    placeAnchor,
    formattingOpen,
    onToggleFormatting,
    onEmoji,
    onCreatePoll,
    voiceAction,
  } = attachOnly ? {} : props;
  const attachmentOptions = editorOnTriggerDismiss ? { restoreTriggerFocus: true } : undefined;

  return (
    <ComposerMenuButton
      label={t(attachOnly ? 'composer.attachMenu' : 'composer.moreActions')}
      icon={attachOnly ? Icons.PlusCircle : Icons.Plus}
      editorOnTriggerDismiss={editorOnTriggerDismiss}
      triggerButtonRef={triggerButtonRef}
      placeAnchor={placeAnchor}
    >
      {({ choose, chooseAt }) => (
        <>
          <MenuEntry
            role="menuitem"
            className={css.ComposerMenuItem}
            label={t('composer.attach')}
            icon={Icons.Attachment}
            onSelect={choose(onAttach, attachmentOptions)}
          />
          {debugMode && (
            <MenuEntry
              role="menuitem"
              className={css.ComposerMenuItem}
              label={t('composer.attachAppLogs')}
              icon={Icons.File}
              onSelect={choose(onAttachAppLogs, attachmentOptions)}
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
