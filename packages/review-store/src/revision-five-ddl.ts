import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ReviewHistoryError } from "./history-path.ts";

// SQLite emitted these definitions from fresh and upgraded stores at a22f0896.
const objects = new Map<string, readonly [type: string, table: string, ...digests: (string | null)[]]>([
  ["review_cluster_disposition", ["table", "review_cluster_disposition", "1c3d49e5f359beaa4c73fdf347d19ec501fdcae5bcd0f078ea12fcba1a22df6c"]],
  ["review_cluster_disposition_by_action", ["index", "review_cluster_disposition", "ea556c6de0c965e4fabb4f41c977fd06510db21c851322f3849e1eeedac1999b"]],
  ["review_cluster_disposition_by_family", ["index", "review_cluster_disposition", "f8ea4d463fd8fdbe1750dc85ea1912b6f64f604da7e7eeb7e469db35843fc4a9"]],
  ["review_event", ["table", "review_event", "3cbaeba783bae8d505c13442250573c730a470db561ff760d21e228917c38672"]],
  ["review_final_verdict", ["table", "review_final_verdict", "c79d86768f72f294fde75c92e1a89be8a7cb1c7be58406539ce5f04eb4908bf0"]],
  ["review_finding", ["table", "review_finding", "12c8325b3e23d12749a2e3841c45e33bea0f3470a975f2913d23675e826d30b0"]],
  ["review_finding_append_only", ["trigger", "review_finding", "ed9ec28571922967ceba0bae31b38ea2283514f267448083af8426bba1b42af1"]],
  ["review_finding_by_assessment", ["index", "review_finding", "1d3191c541ccdddbf3ec2f782c3b650f7d787da343f605bfa133ef8ed9d49774"]],
  ["review_finding_identity_run", ["table", "review_finding_identity_run", "2c0f19b20a797dfaa410d9fa3808f1c181daa1b6e169294eb4a50c75185f71c0"]],
  ["review_finding_judgment", ["table", "review_finding_judgment", "0c3e2aee4fb5a5666bdb41d30e0094a59ae743a5dca918b4ff674cfbed8f4fa5"]],
  ["review_finding_judgment_by_version", ["index", "review_finding_judgment", "d1a9b343d6355c8e22422cd9e213b5f09111d45f8c8aa1462e60469d379fe990"]],
  ["review_finding_pair", ["table", "review_finding_pair", "f04269942a5eb339ed03c3e20f4e668d335ec8070e6652b5f5170c02cc2b4930"]],
  ["review_finding_pair_by_verdict", ["index", "review_finding_pair", "fa9b08353eafc325bc69f0edbe8e502bd4bed35f996e78f38a8fbdcd90822d75"]],
  ["review_finding_routing", ["table", "review_finding_routing", "2b4cb9bb4d0c1256e5572dca0d41e164a5dff1ea4e03c26abf2abe7d010a564a"]],
  ["review_finding_routing_append_only_delete", ["trigger", "review_finding_routing", "16a5a010aac10468b5a8bba7e686cc62fcce9cb4dbc9126082fba5cfc40c98c0"]],
  ["review_finding_routing_append_only_update", ["trigger", "review_finding_routing", "2e0b9acbc760fa650a1c61593c8b6f7982508a79ea86774933fb98a8e90b5867"]],
  ["review_finding_routing_by_finding", ["index", "review_finding_routing", "879cb0aaaea1b30cd800a695f90d058469e56609f6512d90c6f647aff67c13ee"]],
  ["review_finding_routing_by_route", ["index", "review_finding_routing", "e6fa64fc7df4ceb43a682b30574233aba49ef6f663472c0aa3aa2a7c513f0ece"]],
  ["review_finding_source", ["table", "review_finding_source", "b4f4bde48a093a2cdd6ae2bcd1f89f7b9163c2c7ccbea856339cbeb3d4212044"]],
  ["review_finding_source_by_seat", ["index", "review_finding_source", "889133caee62acf59dfcf6fb7a7e7f1d9ae1226fe0ac3b75a44929a267f859dd"]],
  ["review_judge_run", ["table", "review_judge_run", "423801ece62f017a74de441ce690104a13e959dbd7da92544054a5642d0ab651"]],
  ["review_judge_run_by_round", ["index", "review_judge_run", "f7fc6690aa8247fc076b21b5fb48af95dc9a93e94876d8f135b5cdc3d1c96bcf"]],
  ["review_judge_run_one_live_or_completed", ["index", "review_judge_run", "7ae9bae1099bf34324d0a85115e9609a5ce8137dc85f339aae3f910fa9534453"]],
  ["review_legacy_batch", ["table", "review_legacy_batch", "bf888e9f73497b39235a7814eb43a2d19e3c22c8e8dc64c6a8285eeda074647a"]],
  ["review_legacy_batch_active", ["index", "review_legacy_batch", "1cfc867bc2457be8e87b6031f9ca58998b7a8523f8e9a3f2871b2284be601407"]],
  ["review_legacy_batch_single_active", ["index", "review_legacy_batch", "114323c96b16a2f9764b6c3237209f4ba5a7f0d12aefa59ca8df05bf5f2f851b"]],
  ["review_legacy_batch_transition", ["table", "review_legacy_batch_transition", "947c6c4df0f1581c340c4a7390acff1a09ae4a94dc4c3dec5ccf5e4c8fd4d5a7"]],
  ["review_legacy_batch_transition_append_only_delete", ["trigger", "review_legacy_batch_transition", "4e5620c77cd82a318201b1f66fa0aafa733261417716cac5db64c43e72796f02"]],
  ["review_legacy_batch_transition_append_only_update", ["trigger", "review_legacy_batch_transition", "9ed6523cc5d71cdb3060e1b2c12ec89be45c6a6e1d5d72138017038b42bf86d0"]],
  ["review_legacy_declared_total", ["table", "review_legacy_declared_total", "1357fea7fd43b331ccdad5083908dc1205b82fe55c89e90d8239a850781803b0", "58639de3cd64b08c5eca2a140892bfd3746ac5f7edb60ddbda72737146a2ab43"]],
  ["review_legacy_import", ["table", "review_legacy_import", "35cb904bdddc04ebc6a7733cd50e70aebab628a156c39b7c02df584b47d048f0"]],
  ["review_legacy_reconciliation", ["table", "review_legacy_reconciliation", "47fde1644a21241864ed64439238f7f55a907fd245c7c7b1f8ef9060e5eafab9", "eec5b3c9cd13933dcea27e76464ab12ae758b3579818d95cc9cab344bd7957f7"]],
  ["review_legacy_row", ["table", "review_legacy_row", "171602fbd174e3b1edaab44a5a525691acf72ddbf9d31519bee7f43094f1dd89", "35ffaff8958a46670d67a7e8912d81e926218e4742d1af5a5210afb5a53fd1ca"]],
  ["review_legacy_row_by_repo_pr", ["index", "review_legacy_row", "0d6fe48e2b55026b0107d32c8a8620518f2bc3bb022226df9c5ad90c21660bbc"]],
  ["review_legacy_row_by_seat", ["index", "review_legacy_row", "0adaf22f08484be4692d618bcbc615d09b1c9402b15697c86b7a0a47e1d65e03"]],
  ["review_panel_proof", ["table", "review_panel_proof", "66101ddb43e69e97a767f2f7188732ac546338239406b3b952c5bb8c97c8759d"]],
  ["review_publication_attempt", ["table", "review_publication_attempt", "b231ccd72679b57ba20c27da674d9193ff861eceb5afa13ae661f75df3135a85"]],
  ["review_publication_intent", ["table", "review_publication_intent", "003a671c120a8afc8cc665f541070f379d15cf689472d5e0593aa006fbc617d2"]],
  ["review_round", ["table", "review_round", "4411e8cff5cb42f594eea113f0a773f5c5e7ef226c6b16e3df4b4740500add61", "6a585564917066bfafab31a88f577b612e161a59dbc4c840d8f78af68a013f38", "a92c920582daf7d570e4218dd74cef0cadff46a6b3a2b15e2a02b98c90fa2626", "61c5e8717256581157203e24bd0da7c1e9f06649f83a9b26b6ac3e669d675541"]],
  ["review_round_by_date", ["index", "review_round", "04a4638d8cd11bbd83da8b9431d7d87e708fa754dbfbc1607d2bf7a2a1b6db84"]],
  ["review_round_by_repo_pr", ["index", "review_round", "e57bafe94c799557464e9810d310e0f7deb8fab0b3ffddd20c44cbe5803c7c0b"]],
  ["review_round_by_superseded_round", ["index", "review_round", "1b1e232a7dfab57375bb7341ee3fb65b3990034f77d730790c279408d5a8cfe5"]],
  ["review_seat", ["table", "review_seat", "cc037aca67d2eea85aaa7d3e5952ba9dddf84431f0b959fecc419a46e150b6bc", "05bde7cd839d91845c4f76a3cb39f3575175a2b86f58cdbe78da1f344a8ff436"]],
  ["review_seat_by_seat", ["index", "review_seat", "cfa3d10a0705e9cc89d0a151f9a02e1a9bef02fb9aa2e7a194198f9d24466d42"]],
  ["review_seat_by_verdict", ["index", "review_seat", "4fc2840a0f22d233bae7d87f3b0ab9641c7fc8a5a8f61074f9d71c3a7c51f3b3"]],
  ["review_verdict_run", ["table", "review_verdict_run", "1735eb5a6ae1f5d22b9f74b8a44b629bb3580fe2ed47f886c4b502c25fb1e04e"]],
  ["sqlite_autoindex_review_cluster_disposition_1", ["index", "review_cluster_disposition", null]],
  ["sqlite_autoindex_review_event_1", ["index", "review_event", null]],
  ["sqlite_autoindex_review_final_verdict_1", ["index", "review_final_verdict", null]],
  ["sqlite_autoindex_review_final_verdict_2", ["index", "review_final_verdict", null]],
  ["sqlite_autoindex_review_finding_1", ["index", "review_finding", null]],
  ["sqlite_autoindex_review_finding_identity_run_1", ["index", "review_finding_identity_run", null]],
  ["sqlite_autoindex_review_finding_judgment_1", ["index", "review_finding_judgment", null]],
  ["sqlite_autoindex_review_finding_pair_1", ["index", "review_finding_pair", null]],
  ["sqlite_autoindex_review_finding_source_1", ["index", "review_finding_source", null]],
  ["sqlite_autoindex_review_judge_run_1", ["index", "review_judge_run", null]],
  ["sqlite_autoindex_review_legacy_declared_total_1", ["index", "review_legacy_declared_total", null]],
  ["sqlite_autoindex_review_legacy_import_1", ["index", "review_legacy_import", null]],
  ["sqlite_autoindex_review_legacy_reconciliation_1", ["index", "review_legacy_reconciliation", null]],
  ["sqlite_autoindex_review_legacy_row_1", ["index", "review_legacy_row", null]],
  ["sqlite_autoindex_review_legacy_row_2", ["index", "review_legacy_row", null]],
  ["sqlite_autoindex_review_panel_proof_1", ["index", "review_panel_proof", null]],
  ["sqlite_autoindex_review_publication_attempt_1", ["index", "review_publication_attempt", null]],
  ["sqlite_autoindex_review_publication_intent_1", ["index", "review_publication_intent", null]],
  ["sqlite_autoindex_review_round_1", ["index", "review_round", null]],
  ["sqlite_autoindex_review_seat_1", ["index", "review_seat", null]],
  ["sqlite_autoindex_review_verdict_run_1", ["index", "review_verdict_run", null]],
  ["sqlite_autoindex_store_meta_1", ["index", "store_meta", null]],
  ["store_meta", ["table", "store_meta", "144c9bc5ae652365970b7079a6a1b0b8aed3d21ff4211489bcd392babdbe89a6"]],
]);

const pinnedObjects = new Map([...objects].map(([name, definition]) => [`${definition[0]}:${name}`, definition]));
const pinnedTables = new Set([...objects.values()].map(([, table]) => table));
const ddlTokens = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\r\n]*(?:\r\n|\r|\n|$)|\/\*[\s\S]*?\*\/|\s+|[(),]/gu;

function normalizeSpacing(sql: string): string {
  return sql.replace(ddlTokens, (token) => token.trim() === "" ? " " : token).trim();
}

function tableDefinition(sql: string): string {
  const start = sql.indexOf("(");
  const columns: string[] = [];
  const constraints: string[] = [];
  let depth = 1;
  let clauseStart = start + 1;
  for (const match of sql.slice(clauseStart).matchAll(ddlTokens)) {
    const [token] = match;
    if (token === "(") depth += 1;
    if (token === ")") depth -= 1;
    if (depth !== 0 && (depth !== 1 || token !== ",")) continue;
    const boundary = start + 1 + match.index;
    const clause = normalizeSpacing(sql.slice(clauseStart, boundary));
    const firstToken = clause.split(/[ (]/u, 1)[0];
    if (firstToken === "CHECK" || firstToken === "CONSTRAINT" || firstToken === "FOREIGN" ||
        firstToken === "PRIMARY" || firstToken === "UNIQUE") constraints.push(clause);
    else columns.push(clause);
    if (depth === 0) return JSON.stringify([
      normalizeSpacing(sql.slice(0, start)), columns.sort(), constraints, normalizeSpacing(sql.slice(boundary + 1)),
    ]);
    clauseStart = boundary + 1;
  }
  return sql;
}

function digestDdl(type: string, sql: string | null): string | null {
  if (sql === null) return null;
  const source = sql.replace(/^CREATE TABLE "([a-z_]+)"/u, "CREATE TABLE $1");
  const normalized = type === "table" ? tableDefinition(source) : normalizeSpacing(source);
  return createHash("sha256").update(normalized).digest("hex");
}

export function verifyRevisionFiveDdl(database: DatabaseSync): void {
  const missing = new Set(pinnedObjects.keys());
  for (const { name, type, tbl_name: table, sql } of database.prepare("SELECT name, type, tbl_name, sql FROM main.sqlite_schema").iterate()) {
    if (typeof name !== "string" || typeof table !== "string" || (typeof sql !== "string" && sql !== null) ||
        (type !== "table" && type !== "index" && type !== "trigger" && type !== "view")) {
      throw new ReviewHistoryError("incompatible", "Invalid revision 5 schema object");
    }
    const key = `${type}:${name}`;
    const expected = pinnedObjects.get(key);
    if (expected === undefined) {
      if (pinnedTables.has(table) || type === "trigger" || type === "view") {
        throw new ReviewHistoryError("incompatible", `Unexpected revision 5 ${type} ${name}`);
      }
      continue;
    }
    const [, pinnedTable, ...digests] = expected;
    if (table !== pinnedTable || !digests.includes(digestDdl(type, sql))) {
      throw new ReviewHistoryError("incompatible", `Review revision 5 ${type} ${name} is incompatible`);
    }
    missing.delete(key);
  }
  if (missing.size !== 0) {
    throw new ReviewHistoryError("incompatible", `Missing revision 5 schema objects: ${[...missing].join(", ")}`);
  }
}
