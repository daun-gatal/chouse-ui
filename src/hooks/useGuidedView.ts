import { useEffect, useState } from "react";

/**
 * A page's sub-view, opened on the one a `guide` link names. The guide only
 * says where to land (a tour step, or a link from Fleet or Chobi): it must not
 * pin the view, because the parameter stays in the URL while a tour runs and
 * the other sub-tabs have to keep working meanwhile. A new guide value lands again.
 */
export function useGuidedView<T extends string>(
  guided: T | undefined,
  initial: T,
): [T, (view: T) => void] {
  const [view, setView] = useState<T>(guided ?? initial);

  useEffect(() => {
    if (guided) setView(guided);
  }, [guided]);

  return [view, setView];
}
