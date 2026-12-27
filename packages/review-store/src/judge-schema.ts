import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ReviewHistoryError } from "./history-path.ts";
import { verifyRevisionFiveDdl } from "./revision-five-ddl.ts";
import { REVIEW_HISTORY_REVISION } from "./schema.ts";

// The retained schema has both freshly created and migrated tables. Keep the accepted variants tied to their DDL.
const definitions = new Map<string, string[]>([
  ["review_finding_routing", [
    "042dec015103d4d79435e5e2468ce144bc49311b13e022db0db861356e4091d0",
    "a5d7c5d2f552aa0654404ff2c43cd825bf000eefb1d0b1f17c796c69456a9e90",
    "7ca9f207d0f7fe9af894e63b022a2ffa5ee3c00f0a33a65b51dc47ebc30240d7",
  ]],
  ["review_finding_judgment", [
    "23f3172c7239ba45a6e78a0ad1a1025e5ace796eae1bdfa2f0a74b5a7a1dd8bf",
    "e256b5c04f5dfdce770ae60475923d0251c431e3c5fde3e5dd4c030724af856e",
  ]],
  ["review_judge_run", [
    "114ff5a2d74b578ba94affff728e1da1617c5f1a386106bec4e6a9d386a18d59",
    "8f27897b9c3e5cc6df1503e34005ebc26c694e9cf87a065ee2dc90defa13743a",
    "d2c09aa83c6ad2ef6573dd8144830a44fd2990befb12cbb0d7c961e0b86adf51",
  ]],
  ["review_finding_routing_by_finding", ["879cb0aaaea1b30cd800a695f90d058469e56609f6512d90c6f647aff67c13ee"]],
  ["review_finding_routing_by_route", ["e6fa64fc7df4ceb43a682b30574233aba49ef6f663472c0aa3aa2a7c513f0ece"]],
  ["review_finding_judgment_by_version", ["d1a9b343d6355c8e22422cd9e213b5f09111d45f8c8aa1462e60469d379fe990"]],
  ["review_judge_run_by_round", ["f7fc6690aa8247fc076b21b5fb48af95dc9a93e94876d8f135b5cdc3d1c96bcf"]],
  ["review_judge_run_one_live_or_completed", ["7ae9bae1099bf34324d0a85115e9609a5ce8137dc85f339aae3f910fa9534453"]],
  ["review_finding_routing_append_only_update", ["2e0b9acbc760fa650a1c61593c8b6f7982508a79ea86774933fb98a8e90b5867"]],
  ["review_finding_routing_append_only_delete", ["16a5a010aac10468b5a8bba7e686cc62fcce9cb4dbc9126082fba5cfc40c98c0"]],
]);

export function verifyJudgeSchema(database: DatabaseSync): void {
  if (database.prepare("SELECT value FROM main.store_meta WHERE key = 'schema_revision'").get()?.value === REVIEW_HISTORY_REVISION) {
    verifyRevisionFiveDdl(database);
    return;
  }
  const required = new Set(["review_finding_routing", "review_finding_judgment", "review_judge_run",
    "review_judge_run_one_live_or_completed", "review_finding_routing_append_only_update", "review_finding_routing_append_only_delete"]);
  for (const { name, sql } of database.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE sql IS NOT NULL
    AND tbl_name IN ('review_finding_routing', 'review_finding_judgment', 'review_judge_run')`).all()) {
    if (typeof name !== "string" || typeof sql !== "string") throw new ReviewHistoryError("incompatible", "Invalid judge schema object");
    const normalized = sql.replace(/^CREATE TABLE "([a-z_]+)"/u, "CREATE TABLE $1").replace(/\s+/gu, " ").trim();
    const digest = createHash("sha256").update(normalized).digest("hex");
    if (!definitions.get(name)?.includes(digest)) throw new ReviewHistoryError("incompatible", `Unsupported judge schema object ${name}`);
    required.delete(name);
  }
  if (required.size > 0) throw new ReviewHistoryError("incompatible", `Missing judge schema objects: ${[...required].join(", ")}`);
}
