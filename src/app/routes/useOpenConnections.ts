import { useNavigate } from 'react-router-dom';
import { getConnectionsPath } from './pathUtils';

/** Push one Chat entry so Back uses the originating route in app history. */
export function useOpenConnections() {
  const navigate = useNavigate();
  return (...args: Parameters<typeof getConnectionsPath>) => {
    void navigate(getConnectionsPath(...args));
  };
}
