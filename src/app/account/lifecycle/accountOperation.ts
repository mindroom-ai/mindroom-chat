let pending = 0;
export const accountOperationInFlight = () => pending > 0;

// A tab should not yield the client in the middle of an account operation.
export const trackAccountOperation =
  <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) =>
  async (...args: Args) => {
    pending += 1;
    try {
      return await run(...args);
    } finally {
      pending -= 1;
    }
  };
