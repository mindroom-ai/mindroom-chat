import { useCallback, useLayoutEffect, useRef, type ComponentType, type ReactNode } from 'react';
import { isPluginEnabled, usePluginClientConfig } from './pluginConfig';
import { PluginSlotBoundary, type ReportFailure } from './PluginSlotBoundary';
import {
  registeredPlugins,
  type RegisteredPlugin,
  type AccountMenuSlotProps,
  type AccountAvatarBadgeProps,
} from './registry';
import { AvatarBadge } from './PluginAccountSlot.css';

function useAccountContributions<P extends object>(
  select: (plugin: RegisteredPlugin) => readonly ComponentType<P>[] | undefined,
  props: P,
  reportFailure: ReportFailure,
  render?: (Component: ComponentType<P>, props: P) => ReactNode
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
            {render ? render(Component, props) : <Component {...props} />}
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

function LiveAccountMenuContribution({
  Control,
  closeMenu,
  ...account
}: AccountMenuSlotProps & { Control: ComponentType<AccountMenuSlotProps> }) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const closeIfMounted = useCallback(() => {
    if (mounted.current) closeMenu();
  }, [closeMenu]);
  return <Control {...account} closeMenu={closeIfMounted} />;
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
    reportFailure,
    (Control, account) => <LiveAccountMenuContribution Control={Control} {...account} />
  );
  return controls.length > 0 && <div className={className}>{controls}</div>;
}
