import { type ReactNode, useId } from 'react';
import { Box, Text } from 'folds';
import { SettingsCard } from './SettingsCard';
import { SettingScopeLabel } from './SettingScopeLabel';
import { ScopedHeading } from './scopeLabel.css';

type SettingsSectionProps = {
  /** The heading over the card; a card in an Advanced fold may go without. */
  title?: string;
  /** Registry id of a setting that shares its scope with every tile in the section. */
  scopeId?: string;
  children: ReactNode;
};

/** A titled card of setting tiles, the unit every settings page is built from. */
export function SettingsSection({ title, scopeId, children }: SettingsSectionProps) {
  const id = useId();
  const titleId = scopeId && title ? `${id}-title` : undefined;
  const descriptionId = titleId ? `${id}-scope` : undefined;
  return (
    <Box
      direction="Column"
      gap="100"
      role={titleId ? 'group' : undefined}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      {title && (
        <Text size="L400" className={titleId ? ScopedHeading : undefined} data-settings-heading="">
          {titleId ? <span id={titleId}>{title}</span> : title}
          {scopeId && <SettingScopeLabel id={scopeId} labelId={descriptionId} />}
        </Text>
      )}
      <SettingsCard>{children}</SettingsCard>
    </Box>
  );
}
