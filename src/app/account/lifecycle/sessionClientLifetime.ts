// Covers store opening, the running client, and its drain on unmount. The session store can
// announce a switch before React starts unmounting the old client.
const sessionClients = new Map<string, Promise<void>>();

export const waitForSessionClient = (sessionId: string): Promise<void> | undefined =>
  sessionClients.get(sessionId);

export function trackSessionClient(sessionId: string) {
  const previous = waitForSessionClient(sessionId);
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  const lifetime = previous ? previous.then(() => promise) : promise;
  sessionClients.set(sessionId, lifetime);
  const release = () => {
    resolve();
    void lifetime.then(() => {
      if (sessionClients.get(sessionId) === lifetime) sessionClients.delete(sessionId);
    });
  };
  return { previous, release };
}
