export interface ViewerFormatOptions {
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
}
const viewerCount = new Intl.NumberFormat(undefined);

function pinned(options: ViewerFormatOptions | undefined): boolean {
  return options?.locale !== undefined || options?.timeZone !== undefined;
}

/** A count with the viewer's digit grouping. */
export function formatCount(value: number, options?: ViewerFormatOptions): string {
  return (pinned(options) ? new Intl.NumberFormat(options?.locale) : viewerCount).format(value);
}
