import { type ComponentType, lazy, useState } from 'react';

/** Pages from the same chunk share its import, whether preloaded or first requested by React. */
export function routeModule<M extends object>(importModule: () => Promise<M>, onLoad?: () => void) {
  let loaded: M | undefined;
  let request: Promise<M> | undefined;
  const load = (): Promise<M> => {
    request ??= importModule().then(
      (module) => {
        loaded = module;
        onLoad?.();
        return module;
      },
      (error: unknown) => {
        // A failed speculative import must not prevent the route from trying again.
        request = undefined;
        throw error;
      }
    );
    return request;
  };

  const page = <P extends object>(pick: (module: M) => ComponentType<P>): ComponentType<P> => {
    // React.lazy's exotic component renders like the component it loads.
    const Lazy = lazy(async () => ({ default: pick(await load()) })) as unknown as ComponentType<P>;
    return function LazyPage(props: P) {
      // Use an already loaded export directly: otherwise each nested page suspends in turn.
      // Keep that choice for this mount so the page retains its state.
      const [Component] = useState(() => (loaded ? pick(loaded) : Lazy));
      return <Component {...props} />;
    };
  };

  return { load, page };
}
