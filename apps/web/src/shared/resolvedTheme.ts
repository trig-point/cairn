export type ResolvedTheme = "light" | "dark";

const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

function darkSchemeQuery(): MediaQueryList | undefined {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(DARK_SCHEME_QUERY)
    : undefined;
}

/** A chosen Light or Dark on the root element wins; otherwise, the OS decides. */
export function readResolvedTheme(): ResolvedTheme {
  const chosen = document.documentElement.dataset.theme;
  if (chosen === "light" || chosen === "dark") {
    return chosen;
  }
  return darkSchemeQuery()?.matches === true ? "dark" : "light";
}

/** Calls back when the chosen theme changes or, if System is selected, when the OS theme changes. */
export function subscribeToResolvedTheme(onChange: () => void): () => void {
  const attributeObserver = new MutationObserver(onChange);
  attributeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const scheme = darkSchemeQuery();
  scheme?.addEventListener("change", onChange);
  return () => {
    attributeObserver.disconnect();
    scheme?.removeEventListener("change", onChange);
  };
}
