import type { ComponentProps, ComponentType } from 'react';
import { isPluginEnabled, usePluginClientConfig } from './pluginConfig';
import { PluginSlotBoundary } from './PluginSlotBoundary';
import {
  registeredPlugins,
  type RegisteredPlugin,
  type AccountMenuSlotProps,
  type AccountAvatarBadgeProps,
} from './registry';
import { AvatarBadge } from './PluginAccountSlot.css';

type ReportFailure = ComponentProps<typeof PluginSlotBoundary>['reportFailure'];

function useAccountContributions<P extends object>(
  select: (plugin: RegisteredPlugin) => readonly ComponentType<P>[] | undefined,
  props: P,
  reportFailure: ReportFailure
) {
  const config = usePluginClientConfig();
  return registeredPlugins.flatMap((plugin) =>
    isPluginEnabled(config, plugin.id)
      ? (select(plugin) ?? []).map((Component, index) => (
          <PluginSlotBoundary
            key={`${plugin.tag}:${index}`}
            tag={plugin.tag}
            reportFailure={reportFailure}
          >
            <Component {...props} />
          </PluginSlotBoundary>
        ))
      : []
  );
}

/** Signed-in plugin contributions that belong to the account, not to a room or page. */
export function PluginAccountSlot({ reportFailure }: { reportFailure: ReportFailure }) {
  return useAccountContributions((plugin) => plugin.accountSlot, {}, reportFailure);
}

export function PluginAccountAvatarBadge({
  reportFailure,
  ...account
}: {
  reportFailure: ReportFailure;
} & AccountAvatarBadgeProps) {
  const badges = useAccountContributions(
    (plugin) => plugin.accountAvatarBadge,
    account,
    reportFailure
  );
  return (
    badges.length > 0 && (
      <span className={AvatarBadge} aria-hidden inert>
        {badges}
      </span>
    )
  );
}

export function PluginAccountMenuSlot({
  reportFailure,
  className,
  ...props
}: {
  className: string;
  reportFailure: ReportFailure;
} & AccountMenuSlotProps) {
  const controls = useAccountContributions(
    (plugin) => plugin.accountMenuSlot,
    props,
    reportFailure
  );
  return controls.length > 0 && <div className={className}>{controls}</div>;
}
