const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const isHttpMethod = (method: string) => METHODS.includes(method);

// The generic allowlist never admits secret answers or direct-only routes.
export const isMatrixHttpRoute = (path: string, method = 'GET'): boolean => {
  const verb = method.toUpperCase();
  if (!isHttpMethod(verb)) return false;
  if (path === '/api/plugins' || path === '/api/github/status') return verb === 'GET';
  if (path === '/api/call-transcripts/v1/destination') return verb === 'GET';
  if (
    path === '/api/client/agents' ||
    path === '/api/client/codex-usage' ||
    path === '/api/client/codex-usage/available'
  )
    return verb === 'GET';
  if (/^\/api\/audit\/agent-actions(?:\/[^/]+)?$/.test(path)) return verb === 'GET';
  if (path === '/api/github/request') return verb === 'POST';
  if (/^\/api\/rooms\/[^/]+\/background-jobs\/[^/]+$/.test(path)) return verb === 'GET';
  if (path === '/api/reminders') return verb === 'GET' || verb === 'POST';
  if (/^\/api\/reminders\/[^/]+$/.test(path)) return verb === 'PATCH' || verb === 'DELETE';
  if (path === '/api/personal-status') return ['GET', 'PUT', 'DELETE'].includes(verb);
  return /^\/api\/(?:plugins\/[^/]+\/.*|client\/triggers|calls\/v1\/rooms\/[^/]+\/agents|rooms\/[^/]+\/(?:workspaces|terminals|agents\/[^/]+\/(?:profile|terminals(?:\/[^/]+)?|workspace\/(?:entry|file|folder|move))|triggers(?:\/[^/]+)?)|composer\/v1\/(?:status|rewrite)|dictation\/v1\/(?:status|transcribe)|call-transcripts\/v1\/(?:rooms\/[^/]+\/call|calls\/[^/]+\/(?:leave|pause|speech)))$/.test(
    path
  );
};

export const isPinnedSecretRequestRoute = (route: string, method: string) =>
  method === 'POST' && /^\/api\/rooms\/[^/?]+\/secret-requests\/[\w-]{1,128}$/.test(route);
