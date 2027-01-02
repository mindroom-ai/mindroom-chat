const pending = new Set<Promise<void>>();
export const accountOperationInFlight = () => pending.size > 0;

// A tab should not yield the client in the middle of an account operation.
export const trackAccountOperation =
  <Args extends unknown[]>(run: (...args: Args) => Promise<void>) =>
  (...args: Args) => {
    const operation = run(...args).finally(() => pending.delete(operation));
    pending.add(operation);
    return operation;
  };
