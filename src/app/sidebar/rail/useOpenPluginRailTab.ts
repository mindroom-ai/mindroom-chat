import { useNavigate } from 'react-router-dom';
import { useOpenDestination } from '../../navigation/destinationContext';
import { pluginRoutePath } from '../../plugins/pluginPages';
import type { RegisteredRailTab } from '../../plugins/railTabs';

export function useOpenPluginRailTab(tab: RegisteredRailTab) {
  const navigate = useNavigate();
  const openDestination = useOpenDestination();
  const path = pluginRoutePath(tab.pluginId, tab.path);
  const open = () => {
    if ('id' in tab.destination) openDestination({ destination: tab.destination.id });
    else void navigate(path);
  };
  return { path, open };
}
