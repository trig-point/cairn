export const LOCAL_TOOL_HANG_CEILING_MS = 300_000;
/** The three gateway images are about 260 MB to download, which takes 17 minutes at 2 Mbit/s. */
export const GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS = 20 * 60_000;
/** On a slow Windows machine the two PowerShell reads of each key store still fit. */
export const SAVED_KEY_READ_MILLISECONDS = 30_000;
/** Setup has already succeeded, so its notice about reviewers waits only this long. */
export const REVIEWER_REPORT_MILLISECONDS = 10_000;
export const WSL_HOLDER_START_MILLISECONDS = 15_000;
