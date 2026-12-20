import { Switch } from '../../ui/kit/Switch';
import { Box, color, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { SequenceCard } from '../../ui/SequenceCard';
import { SettingTile } from '../../ui/SettingTile';
import {
  type RailButton,
  useOfferedRailButtons,
  usePluginRailTabToggle,
  useRailButtonToggle,
} from '../railButtons';
import { getCommandPaletteShortcutLabel } from '../../shortcuts/paletteShortcut';
import { formatShortcut } from '../../shortcuts/shortcuts';
import { SIDEBAR_SWITCH_SECTIONS } from '../../preferences/settingsRegistry';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { type RegisteredRailTab, usePluginRailTabs } from '../../plugins/railTabs';
import { registeredPlugins } from '../../plugins/registry';
import { pluginRailTabSettingId } from '../settingsSearchIndex';
import { PluginRailTabAvailability } from '../PluginRailTabAvailability';

type AgentInterfaceSettingsProps = {
  className?: string;
};

type SidebarSettingSwitchProps = {
  focusId: string;
  title: string;
  description: string;
};

function SidebarSettingSwitch({
  focusId,
  title,
  description,
  available = true,
  toggle: { checked, saveFailed, setChecked },
}: SidebarSettingSwitchProps & {
  available?: boolean;
  toggle: ReturnType<typeof useRailButtonToggle>;
}) {
  const { t } = useTranslation();
  const blocked = !available && !checked;

  return (
    <SettingTile
      focusId={focusId}
      title={title}
      description={available ? description : t('featureUi.settings.sidebar.tabUnavailable')}
      after={
        <Switch
          checked={checked}
          aria-disabled={blocked || undefined}
          onChange={blocked ? undefined : setChecked}
        />
      }
    >
      {saveFailed && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {t('settings.general.interface.saveFailed')}
        </Text>
      )}
    </SettingTile>
  );
}

function AccountSettingSwitch({
  button,
  ...tile
}: SidebarSettingSwitchProps & { button: RailButton }) {
  return <SidebarSettingSwitch {...tile} toggle={useRailButtonToggle(button)} />;
}

function PluginSettingSwitch({ tab }: { tab: RegisteredRailTab }) {
  const { t } = useTranslation();
  const toggle = usePluginRailTabToggle(tab.key);
  return (
    <PluginRailTabAvailability tab={tab}>
      {(available) => (
        <SidebarSettingSwitch
          focusId={pluginRailTabSettingId(tab.key)}
          title={tab.label}
          description={tab.description || t('mindroomUi.sidebar.visibilityMenu.showInSidebar')}
          toggle={toggle}
          available={available}
        />
      )}
    </PluginRailTabAvailability>
  );
}

/**
 * Settings › Sidebar: switches for each icon rail button the deployment offers, split into
 * Navigation, MindRoom and Plugins sections and backed by `io.mindroom.settings` account data.
 */
export function AgentInterfaceSettings({ className }: AgentInterfaceSettingsProps) {
  const { t } = useTranslation();
  const offered = useOfferedRailButtons();
  const pluginTabs = usePluginRailTabs(registeredPlugins, usePluginClientConfig());
  const shortcut = getCommandPaletteShortcutLabel();
  const helpShortcut = formatShortcut('help');

  return (
    <>
      {SIDEBAR_SWITCH_SECTIONS.map(({ group, switches }) => {
        const visible = switches.filter(({ button }) => offered[button]);
        if (visible.length === 0) return null;
        return (
          <Box key={group} direction="Column" gap="100">
            <Text size="L400" data-settings-heading="">
              {t(group)}
            </Text>
            <SequenceCard
              className={className}
              variant="SurfaceVariant"
              direction="Column"
              gap="400"
            >
              {visible.map(({ button, id, labelKey, descriptionKey }) => (
                <AccountSettingSwitch
                  key={button}
                  focusId={id}
                  button={button}
                  title={t(labelKey)}
                  description={t(descriptionKey, { shortcut, helpShortcut })}
                />
              ))}
            </SequenceCard>
          </Box>
        );
      })}
      {pluginTabs.length > 0 && (
        <Box direction="Column" gap="100">
          <Text size="L400" data-settings-heading="">
            {t('featureUi.settings.plugins.title')}
          </Text>
          <SequenceCard className={className} variant="SurfaceVariant" direction="Column" gap="400">
            {pluginTabs.map((tab) => (
              <PluginSettingSwitch key={tab.key} tab={tab} />
            ))}
          </SequenceCard>
        </Box>
      )}
    </>
  );
}
