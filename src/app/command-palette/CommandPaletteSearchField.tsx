import classNames from 'classnames';
import { useAtomValue } from 'jotai';
import { useOpenDestination } from '../navigation/destinationContext';
import { useTranslation } from 'react-i18next';
import { Badge, Icon, Icons, Text } from 'folds';
import { commandPaletteOpenAtom } from './commandPaletteState';
import {
  getCommandPaletteAriaKeyShortcuts,
  getCommandPaletteShortcutLabel,
} from '../shortcuts/paletteShortcut';
import * as css from '../ui/SearchField.css';

type CommandPaletteSearchFieldProps = {
  /** Sizes and places the field where it sits, such as the phone top bar's touch target. */
  className?: string;
};

/**
 * "Find anything": a button drawn as a search field that opens the command palette on All and
 * names its keyboard shortcut. The phone's top bar and the sidebar's room lists show it.
 */
export function CommandPaletteSearchField({ className }: CommandPaletteSearchFieldProps) {
  const { t } = useTranslation();
  const openTab = useAtomValue(commandPaletteOpenAtom);
  const openDestination = useOpenDestination();
  return (
    // eslint-disable-next-line mindroom/no-raw-button -- The palette opener owns the search-field silhouette and clipped shortcut text.
    <button
      type="button"
      className={classNames(css.SearchField, className)}
      aria-keyshortcuts={getCommandPaletteAriaKeyShortcuts()}
      aria-haspopup="dialog"
      aria-expanded={openTab !== undefined}
      onClick={() => openDestination({ destination: 'dialog/command-palette' })}
    >
      <Icon size="100" src={Icons.Search} />
      <Text as="span" size="T300" truncate className={css.SearchPlaceholder}>
        {t('commandPalette.findAnything')}
      </Text>
      {/* Named by aria-keyshortcuts; its glyphs would only lengthen the button's name. Keys read
      left to right in a right-to-left language too, so ⌘ K never turns into K ⌘. */}
      <Badge
        as="kbd"
        className={css.ShortcutHint}
        variant="Secondary"
        fill="Soft"
        radii="300"
        dir="ltr"
        aria-hidden
      >
        <Text as="span" size="L400">
          {getCommandPaletteShortcutLabel()}
        </Text>
      </Badge>
    </button>
  );
}
