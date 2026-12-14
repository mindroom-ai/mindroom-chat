import { CommandPaletteSearchField } from '../command-palette/CommandPaletteSearchField';
import { hasCustomTitlebar } from '../lib/nativeShell';
import { NavSearchField } from '../ui/SearchField.css';

export const SidebarSearchLauncher = ({ phone }: { phone: boolean }) =>
  phone || hasCustomTitlebar() ? null : <CommandPaletteSearchField className={NavSearchField} />;
