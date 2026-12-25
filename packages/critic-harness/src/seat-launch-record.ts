/** How a seat launch is written to its admission row; a paid one also names the birth of its process. */
export type SeatLaunchRecord = ((pid: number | undefined, birth?: string | null) => void) & { readonly paid?: true };
