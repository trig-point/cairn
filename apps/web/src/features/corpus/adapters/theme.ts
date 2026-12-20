import {useSyncExternalStore} from "react";

import {readResolvedTheme, subscribeToResolvedTheme} from "../../../shared/resolvedTheme.ts";

/*
 * The desktop reads the theme from next-themes, which owns the data-theme
 * attribute on <html>. The web app already writes that attribute itself, so
 * this reads it rather than mounting a second owner that would fight it.
 */
export interface ThemeApi {
	resolvedTheme: string | undefined;
}

export function useTheme(): ThemeApi {
	const resolvedTheme = useSyncExternalStore(subscribeToResolvedTheme, readResolvedTheme, () => undefined);
	return {resolvedTheme};
}
