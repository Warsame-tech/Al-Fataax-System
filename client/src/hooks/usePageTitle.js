import { useEffect } from "react";

/** The browser tab always says just "Faatix" (the page name is not shown). The key is kept so pages need no change. */
// eslint-disable-next-line no-unused-vars
export default function usePageTitle(key) {
  useEffect(() => { document.title = "Faatix"; }, []);
}
