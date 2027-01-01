import { SETUP_FINAL_AGENTS, SETUP_FINAL_CHECK_TIMEOUT_MS } from "@cairn/contract";

export const SETUP_AGENT_CLEANUP_GRACE_MS = 30_000;
// Inventory and reporting need time after all three agents and their cleanup.
const SETUP_INVENTORY_AND_REPORT_RESERVE_MS = 90_000;
export const SETUP_AGENT_CHECK_LIMIT_MS = Math.floor((SETUP_FINAL_CHECK_TIMEOUT_MS - SETUP_INVENTORY_AND_REPORT_RESERVE_MS) / SETUP_FINAL_AGENTS.length) - SETUP_AGENT_CLEANUP_GRACE_MS;
export const LOCAL_TOOL_HANG_CEILING_MS = 300_000;
/** The three gateway images are about 260 MB to download, which takes 17 minutes at 2 Mbit/s. */
export const GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS = 20 * 60_000;
/** On a slow Windows machine the two PowerShell reads of each key store still fit. */
export const SAVED_KEY_READ_MILLISECONDS = 30_000;
/** Setup has already succeeded, so its notice about reviewers waits only this long. */
export const REVIEWER_REPORT_MILLISECONDS = 10_000;
export const WSL_HOLDER_START_MILLISECONDS = 15_000;
