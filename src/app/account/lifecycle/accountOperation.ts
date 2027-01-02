const pending = new Set<Promise<unknown>>();
export const accountOperationInFlight = () => pending.size > 0;

// A tab should not yield the client in the middle of an account operation.
export const trackAccountOperation =
  <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) =>
  (...args: Args) => {
    const operation = run(...args).finally(() => pending.delete(operation));
    pending.add(operation);
    return operation;
  };
