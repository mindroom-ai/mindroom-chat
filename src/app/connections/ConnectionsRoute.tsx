import { ConnectionsPage } from './ConnectionsPage';
import * as css from './ConnectionsRoute.css';

/** The Connections workspace or a browser sign-in visit, as selected by path and intent. */
export function ConnectionsRoute() {
  return (
    <div className={css.ConnectionsRoute}>
      <ConnectionsPage />
    </div>
  );
}
