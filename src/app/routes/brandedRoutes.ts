import { matchRoutes, type RouteObject } from 'react-router-dom';
import { CONNECT_PATH, LOGIN_PATH, REGISTER_PATH, RESET_PASSWORD_PATH } from './paths';

export const AUTH_ROUTE_ID = 'authentication';
export const AUTH_PAGE_PATHS = {
  login: LOGIN_PATH,
  register: REGISTER_PATH,
  resetPassword: RESET_PASSWORD_PATH,
};

/** Theme selection only: the matched authentication branch and pairing page use deployment colors. */
export const usesDeploymentBranding = (
  matches: readonly { route: Pick<RouteObject, 'id' | 'path'> }[] | null
): boolean =>
  matches?.some(({ route }) => route.id === AUTH_ROUTE_ID || route.path === CONNECT_PATH) ?? false;

/** The same route definitions, without page components, for the paint before the router mounts. */
const brandedRoutes: RouteObject[] = [
  { id: AUTH_ROUTE_ID, children: Object.values(AUTH_PAGE_PATHS).map((path) => ({ path })) },
  { path: CONNECT_PATH },
];

export const matchesBrandedAddress = (path: string, basename: string): boolean =>
  usesDeploymentBranding(matchRoutes(brandedRoutes, path, basename));
