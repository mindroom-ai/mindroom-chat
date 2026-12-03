import { Suspense, type CSSProperties } from 'react';
import { color } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { pluginFailure } from '../../plugins/pluginFailure';
import { pluginRoutePath } from '../../plugins/pluginPages';
import { usePluginRailTabs, type RegisteredRailTab } from '../../plugins/railTabs';
import { registeredPlugins } from '../../plugins/registry';
import { PLUGIN_PAGE_PATH } from '../../routes/paths';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../ui/sidebar/SidebarItem';

const DOT_STYLE: CSSProperties = {
  display: 'block',
  inlineSize: '10px',
  blockSize: '10px',
  borderRadius: '9999px',
  backgroundColor: color.Primary.Main,
  boxShadow: `0 0 0 2px ${color.Background.Container}`,
};

const useDefaultTabState = () => undefined;

function RailTab({ tab }: { tab: RegisteredRailTab }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  // Registration snapshots the hook, so this instance always calls the same one.
  const useTabState = tab.useState ?? useDefaultTabState;
  const state = useTabState();
  const targetPath = pluginRoutePath(tab.pluginId, tab.path);
  const active =
    tab.path === ''
      ? matchPath(PLUGIN_PAGE_PATH, pathname)?.params.pluginId === tab.pluginId
      : matchPath({ path: targetPath, end: false }, pathname) !== null;
  const visible = (state?.visible ?? true) || active;
  if (!visible) return null;

  return (
    <SidebarItem active={active}>
      <SidebarItemTooltip tooltip={tab.label}>
        {(tooltipAnchor) => (
          <SidebarAvatar
            ref={tooltipAnchor}
            as="button"
            aria-label={tab.label}
            outlined
            onClick={() => void navigate(targetPath)}
          >
            <tab.icon active={active} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
      {state?.dot === true && (
        <SidebarItemBadge>
          <span style={DOT_STYLE} data-plugin-rail-dot="true" aria-hidden="true" />
        </SidebarItemBadge>
      )}
    </SidebarItem>
  );
}

/** The enabled plugins' rail buttons, each isolated from the others and the rest of the rail. */
export function PluginRailTabs() {
  const tabs = usePluginRailTabs(registeredPlugins, usePluginClientConfig());
  return tabs.map((tab) => (
    <ErrorBoundary
      key={tab.key}
      fallback={null}
      onError={(thrown: unknown, { componentStack }) =>
        reportBoundaryError(pluginFailure(tab.tag, thrown), componentStack)
      }
    >
      <Suspense fallback={null}>
        <RailTab tab={tab} />
      </Suspense>
    </ErrorBoundary>
  ));
}
