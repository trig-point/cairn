import { SETUP_FINAL_AGENTS, SETUP_FINAL_CHECK_TIMEOUT_MS } from "@cairn/contract";

export const SETUP_AGENT_CLEANUP_GRACE_MS = 30_000;
// Inventory and reporting need time after all three agents and their cleanup.
const SETUP_INVENTORY_AND_REPORT_RESERVE_MS = 90_000;
export const SETUP_AGENT_CHECK_LIMIT_MS = Math.floor((SETUP_FINAL_CHECK_TIMEOUT_MS - SETUP_INVENTORY_AND_REPORT_RESERVE_MS) / SETUP_FINAL_AGENTS.length) - SETUP_AGENT_CLEANUP_GRACE_MS;
