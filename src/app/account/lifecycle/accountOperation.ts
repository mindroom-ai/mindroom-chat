const pending = new Set<Promise<void>>();
export const accountOperationInFlight = () => pending.size > 0;
export const trackAccountOperation =
  <Args extends unknown[]>(run: (...args: Args) => Promise<void>) =>
  (...args: Args) => {
    const operation = run(...args).finally(() => pending.delete(operation));
    pending.add(operation);
    return operation;
  };
