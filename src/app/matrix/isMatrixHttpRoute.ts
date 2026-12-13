const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const isHttpMethod = (method: string) => METHODS.includes(method);

// Only routes served by MindRoom's Matrix client HTTP API are admitted. Raw secret submissions
// and admin or other direct-only routes stay direct.
export const isMatrixHttpRoute = (path: string, method = 'GET'): boolean => {
  const verb = method.toUpperCase();
  if (!isHttpMethod(verb)) return false;
  if (path === '/api/plugins' || path === '/api/github/status') return verb === 'GET';
  if (path === '/api/client/agents') return verb === 'GET';
  if (/^\/api\/audit\/agent-actions(?:\/[^/]+)?$/.test(path)) return verb === 'GET';
  if (path === '/api/github/request') return verb === 'POST';
  if (path === '/api/reminders') return verb === 'GET' || verb === 'POST';
  if (/^\/api\/reminders\/[^/]+$/.test(path)) return verb === 'PATCH' || verb === 'DELETE';
  if (path === '/api/sharing/items' || path === '/api/sharing/rules') {
    return verb === 'GET' || verb === 'POST';
  }
  if (/^\/api\/sharing\/items\/[^/]+$/.test(path)) {
    return verb === 'GET' || verb === 'PATCH' || verb === 'DELETE';
  }
  if (/^\/api\/sharing\/items\/[^/]+\/(?:share|dismiss)$/.test(path)) return verb === 'POST';
  if (/^\/api\/sharing\/rules\/[^/]+$/.test(path)) return verb === 'PATCH' || verb === 'DELETE';
  return /^\/api\/(?:plugins\/[^/]+\/.*|client\/triggers|calls\/v1\/rooms\/[^/]+\/agents|rooms\/[^/]+\/(?:workspaces|terminals|agents\/[^/]+\/(?:profile|terminals(?:\/[^/]+)?|workspace\/(?:entry|file|folder|move))|triggers(?:\/[^/]+)?|files(?:\/(?:status|resolve|folders|entries(?:\/[^/]+(?:\/content|\/versions(?:\/[^/]+\/restore)?)?)?|trash(?:\/[^/]+(?:\/restore)?)?))?)|composer\/v1\/(?:status|rewrite)|dictation\/v1\/(?:status|transcribe)|call-transcripts\/v1\/(?:rooms\/[^/]+\/call|calls\/[^/]+\/(?:leave|pause|speech)))$/.test(
    path
  );
};
