import { ConnectionsPage } from './ConnectionsPage';
import * as css from './ConnectionsRoute.css';

/** `/connections`: an in-app view or a browser sign-in visit, as selected by the route intent. */
export function ConnectionsRoute() {
  return (
    <div className={css.ConnectionsRoute}>
      <ConnectionsPage />
    </div>
  );
}
