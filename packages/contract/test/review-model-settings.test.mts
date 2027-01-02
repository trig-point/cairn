import assert from "node:assert/strict";
import test from "node:test";
import * as contract from "../src/index.ts";
import { REVIEW_COMPANIES, REVIEW_COMPANY_NAMES } from "../src/review-panel.ts";

const { companyOf, defaultReviewModelSettings, reviewModelSettingsSchema, reviewModelSettingsAnswerSchema,
  reviewModelSettingsFileSchema, reviewModelSettingsWriteSchema, reviewSeatIdentity } = contract;

function floorDetails(issue: { code: string } | undefined) {
  return issue?.code === "custom" && "params" in issue ? issue.params : undefined;
}

void test("review settings defaults are writable and every list reports its missing voters", () => {
  assert.equal(typeof defaultReviewModelSettings, "function");
  const defaults = defaultReviewModelSettings();
  assert.deepEqual(reviewModelSettingsSchema.parse(defaults), defaults);
  const floors = { full: 5, cheap: 3, fast: 2, approach: 3, crucible: 3 };
  for (const list of Object.keys(floors) as (keyof typeof floors)[]) {
    const result = reviewModelSettingsSchema.safeParse({ ...defaults, [list]: [] });
    assert.equal(result.success, false, list);
    assert.deepEqual(floorDetails(result.error?.issues[0]), { list, field: "models", required: floors[list], actual: 0 });
  }
});

void test("a model offered by two providers counts once toward the voting floor", () => {
  const defaults = defaultReviewModelSettings();
  const fast = [
    { provider: "codex", model: "gpt-6.2-sol", effort: "xhigh", on: true },
    { provider: "gateway", model: "gpt-6.2-sol", effort: "high", on: true },
  ];
  const result = reviewModelSettingsSchema.safeParse({ ...defaults, fast });
  assert.deepEqual(result.error?.issues.map(floorDetails), [
    { list: "fast", field: "models", required: 2, actual: 1 },
    { list: "fast", field: "companies", required: 2, actual: 1 },
  ]);
  const [codex, gateway] = fast;
  assert.ok(reviewModelSettingsSchema.safeParse({
    ...defaults, fast: [codex, { ...gateway, model: "glm-5.4" }],
  }).success);
});

void test("conditional and Muse seats cannot satisfy the independent sign-in floor", () => {
  assert.equal(typeof defaultReviewModelSettings, "function");
  const defaults = defaultReviewModelSettings();
  const full = defaults.full.map(row => ({ ...row, on: row.provider !== "gemini" && row.model !== "claude-sonnet-5-6" }));
  const result = reviewModelSettingsSchema.safeParse({ ...defaults, full });
  assert.equal(result.success, false);
  assert.deepEqual(floorDetails(result.error?.issues[0]), { list: "full", field: "outside-gateway", required: 2, actual: 1 });
  const approach = [
    ...defaults.approach.filter(row => row.provider === "muse" || row.provider === "gateway"),
    { provider: "gemini", model: "gemini-4-neon", effort: "high", on: true },
    { provider: "gemini", model: "gemini-5-neon", effort: "high", on: true },
  ];
  const gap = reviewModelSettingsSchema.safeParse({ ...defaults, approach });
  assert.equal(gap.success, false);
  assert.deepEqual(gap.error?.issues.map(floorDetails), [
    { list: "approach", field: "outside-gateway-companies", required: 2, actual: 1 },
    { list: "approach", field: "outside-gateway-codex-or-claude", required: 1, actual: 0 },
  ]);
});

void test("review rows reject duplicate models, invalid efforts and mutable aliases", () => {
  assert.equal(typeof defaultReviewModelSettings, "function");
  const defaults = defaultReviewModelSettings();
  const [codex] = defaults.fast;
  assert.ok(codex);
  const accepts = (extra: object) => reviewModelSettingsSchema.safeParse({ ...defaults, ...extra }).success;
  assert.equal(accepts({ fast: [...defaults.fast, { ...codex, on: false }] }), false);
  assert.equal(accepts({ fast: [...defaults.fast, { ...codex, effort: "low" }] }), false);
  assert.equal(accepts({ fast: [...defaults.fast, { ...codex, effort: "low", on: false }] }), true);
  for (const model of ["opus", "sonnet", "haiku", "claude-opus", "claude-sonnet", "claude-haiku", "claude-sonnet-5-6-latest"]) {
    assert.equal(accepts({ conventions: { model, effort: "high" } }), false, model);
    assert.equal(accepts({ fast: [...defaults.fast, { provider: "claude", model, effort: "high", on: false }] }), false, model);
  }
  assert.equal(accepts({ conventions: { ...defaults.conventions, effort: "none" } }), false);
  for (const [model, effort] of [["gemini-4-neon-high", "high"], ["gemini-4-neon", "max"], ["gemini-4-neon", "minimal"]]) {
    assert.equal(accepts({ fast: [...defaults.fast, { provider: "gemini", model, effort, on: false }] }), false);
  }
  assert.equal(accepts({ fast: [...defaults.fast, { provider: "gemini", model: "gemini-helium", effort: "minimal", on: false }] }), true);
  for (const effort of ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(accepts({ fast: [...defaults.fast, { provider: "gateway", model: "ember-1", effort, on: false }] }), true);
  }
});

void test("gateway models have stable companies and new row IDs retain provider, model and effort", () => {
  assert.equal(typeof companyOf, "function");
  const cases: readonly (readonly [model: string, company: string])[] = [
    ["gpt-6.2-sol", "openai"], ["claude-sonnet-5-6", "anthropic"], ["gemini-4-neon", "google"],
    ["muse-ember-1.1", "meta"], ["grok", "xai"], ["grok-4.7", "xai"], ["mimo-v2.6-pro-rl", "xiaomi"],
    ["ember-1", "ember"], ["ergo-1.0", "ember"], ["qwen3.8-2.4t-a95b", "alibaba"],
    ["deepseek-v4.1-flash-1017", "deepseek"], ["deepseek-v4.1-flash-1214", "deepseek"],
    ["glm-5.3", "zhipu"], ["glm-5.4", "zhipu"], ["kimi-k3.1-pro", "moonshot"], ["minimax-m3.1-flash", "minimax"],
  ];
  assert.deepEqual([...new Set(cases.map(([, company]) => company))].sort(), [...REVIEW_COMPANIES].sort());
  for (const [model, company] of cases) assert.equal(companyOf(model), company, model);
  assert.equal(companyOf("gateway/Ergo-1.0-fast"), "ember");
  assert.equal(companyOf("paid-grok/grok-4.7"), "xai");
  assert.equal(companyOf("paid-grok/grok-5-beta"), "xai");
  const seat = reviewSeatIdentity("review", "gateway", "vendor/ember_1:2", "max");
  assert.equal(seat.id, "review.gateway.max.vendor_s_ember_u_1_c_2");
  assert.match(seat.id, /^[a-z0-9][a-z0-9._-]{0,63}$/u);
  assert.equal(reviewSeatIdentity("review", "gateway", "ergo-1.0", "max").temperature, 1);
  assert.equal(reviewSeatIdentity("review", "gateway", "glm-5.4", "high").temperature, undefined);
  assert.notEqual(seat.id, reviewSeatIdentity("review", "gateway", "vendor_s_ember_u_1_c_2", "max").id);
  assert.notEqual(seat.id, reviewSeatIdentity("review", "gateway", "vendor/ember_1:2", "low").id);
  assert.throws(() => reviewSeatIdentity("review", "gateway", "m".repeat(65), "high"), RangeError);
  const providers = [
    { provider: "codex", company: "openai", pool: "codex-cap" },
    { provider: "claude", company: "anthropic", pool: "claude-cap" },
    { provider: "muse", company: "meta", pool: "muse-cap" },
    { provider: "gemini", company: "google", pool: null },
    { provider: "gateway", company: "zhipu", pool: "gateway-budget" },
  ] satisfies { provider: contract.ReviewModelProvider; company: string; pool: string | null }[];
  for (const { provider, company, pool } of providers) {
    const metadata = reviewSeatIdentity("review", provider, "glm-5.3", "high");
    assert.deepEqual([metadata.company, metadata.pool, metadata.readsFolder, metadata.isMuse], [company, pool, provider === "gateway" || provider === "gemini", provider === "muse"]);
  }
});

void test("a Gemini reviewer added in Settings reads files from the checkout", () => {
  const seat = reviewSeatIdentity("review", "gemini", "gemini-5-neon", "high");
  assert.equal(seat.readsFolder, true);
  assert.equal((contract.parseReviewSeatId(seat.id) as { readsFolder?: boolean })?.readsFolder, true);
  assert.equal((contract.parseReviewSeatId("neon-agy") as { readsFolder?: boolean })?.readsFolder, false);
});

void test("review settings reads carry previous edits and preserve typed write refusals", () => {
  assert.equal(typeof defaultReviewModelSettings, "function");
  const defaults = defaultReviewModelSettings();
  const stamp = { savedBy: "director", savedAt: "2026-12-31T16:00:00.000Z" };
  for (const document of [null, defaults]) {
    const previous = { ...stamp, document };
    assert.ok(reviewModelSettingsFileSchema.safeParse({ ...stamp, document: null, previous, saveId: "687bb8ba-f588-4f75-bf7a-d883016afe53" }).success);
    assert.ok(reviewModelSettingsAnswerSchema.safeParse({ status: "not-set", revision: "unset", readAt: stamp.savedAt, previous }).success);
  }
  const hash = "a".repeat(64);
  const fresh = { ...stamp, status: "fresh", document: defaults, readAt: stamp.savedAt, previous: null, notOffered: [] };
  assert.equal(reviewModelSettingsAnswerSchema.safeParse({ ...fresh, revision: "unset" }).success, false);
  assert.ok(reviewModelSettingsAnswerSchema.safeParse({ ...fresh, revision: hash }).success);
  assert.ok(reviewModelSettingsAnswerSchema.safeParse({
    status: "not-set", revision: hash, readAt: stamp.savedAt, previous: { ...stamp, document: defaults },
  }).success);
  assert.ok(reviewModelSettingsWriteSchema.safeParse({ revision: "unset", document: null }).success);
  for (const code of ["validation", "floor", "revision-conflict", "denied", "unconfirmed"]) {
    assert.ok(reviewModelSettingsAnswerSchema.safeParse({ status: "refused", code, error: "Refused",
      list: "full", field: "models", required: 5, actual: 4 }).success);
  }
  assert.equal(reviewModelSettingsSchema.safeParse(undefined).success, false);
});

void test("reviewer IDs round-trip their parts and keep a pinned model name across efforts", () => {
  const parse = contract.parseReviewSeatId;
  const pinned = parse("sonnet") as { provider: string; model: string; effort: string; name: string };
  const derived = parse("review.claude.max.claude-sonnet-5-6") as typeof pinned;
  assert.deepEqual([pinned.provider, pinned.model, pinned.effort, pinned.name], ["claude", "claude-sonnet-5-6", "high", "sonnet"]);
  assert.deepEqual([derived.provider, derived.model, derived.effort, derived.name], ["claude", "claude-sonnet-5-6", "max", "sonnet"]);
  assert.equal(parse("review.gateway.high.ember_x_bad"), undefined);
  const added = reviewSeatIdentity("review", "gateway", "vendor/model_1", "high");
  const otherEffort = reviewSeatIdentity("review", "gateway", "vendor/model_1", "max");
  const addedName = parse(added.id)?.name;
  assert.equal(addedName, "reviewer.gateway.vendor_s_model_u_1");
  assert.equal(parse(otherEffort.id)?.name, addedName);
  assert.equal(parse(addedName)?.name, addedName);
  assert.equal(parse("reviewer.gateway.vendor_x_model"), undefined);
  const encoded = reviewSeatIdentity("review", "gateway", "vendor/ember_1:2", "max");
  const decoded = parse(encoded.id);
  assert.equal(decoded?.kind, "reviewer");
  if (decoded?.kind === "reviewer") assert.deepEqual([decoded.provider, decoded.model, decoded.effort], ["gateway", "vendor/ember_1:2", "max"]);
  assert.equal(parse("codex-exec-review")?.kind, "legacy");
  const legacy = parse("codex", "review");
  assert.equal(legacy?.kind, "legacy");
  if (legacy?.kind === "legacy") assert.deepEqual([legacy.model, legacy.effort], [null, null]);
  const approach = parse("codex", "approach");
  assert.equal(approach?.kind, "reviewer");
  if (approach?.kind === "reviewer") assert.equal(approach.model, "gpt-6.2-sol");
  assert.equal(parse("sonnet", "approach"), undefined);
  const oldGateway = parse("glm", "review");
  assert.equal(oldGateway?.kind, "legacy");
  if (oldGateway?.kind === "legacy") assert.equal(oldGateway.provider, null);
});

void test("a stored derived ID remains readable when its model and effort become pinned", () => {
  const model = "claude-sonnet-5-6";
  const effort = "high";
  assert.deepEqual(contract.parseReviewSeatId(`review.claude.${effort}.${model}`),
    { kind: "reviewer", family: "review", provider: "claude", model, effort, name: "sonnet",
      company: "anthropic", readsFolder: false, whenAlone: false, pool: "claude-cap" });
});

void test("every pinned model has an established name for stored derived IDs", () => {
  const { full, approach } = defaultReviewModelSettings();
  const history = [
    ["codex", "codex", ["gpt-6.2-sol", "gpt-6.0-astra", "gpt-6.1-sol"]],
    ["codex", "codex-terra", ["gpt-6.1-terra"], true],
    ["claude", "sonnet", ["claude-sonnet-5-6"]],
    ["claude", "opus", ["claude-opus-5-6"], true],
    ["gemini", "gemini-neon", ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash"]],
    ["gemini", "gemini-hydrogen", ["gemini-4-hydrogen"]],
    ["gemini", "gemini-helium", ["gemini-helium"], true],
    ["gateway", "glm", ["glm-5.3", "glm-5.4"]],
    ["gateway", "deepseek", ["deepseek-v4-flash-0731", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1214"]],
    ["gateway", "kimi", ["kimi-k3:native-moonshot", "kimi-k3.1-pro"]],
    ["gateway", "minimax", ["minimax-m3.1-flash"]],
    ["gateway", "ember", ["ember-1", "ergo-1.0"]],
    ["gateway", "qwen", ["qwen3.8-2.4t-a95b"]],
    ["gateway", "grok", ["grok-4.6", "grok-4.7"]],
    ["gateway", "mimo", ["mimo-v2.6-pro-rl"]],
    ["muse", "muse", ["muse-wonder-1.0", "muse-wonder-full-1.0", "muse-spark-1.2", "muse-spark-1.2-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor"]],
    ["muse", "muse-ember", ["muse-ember-1.1"]],
  ] satisfies readonly (readonly [contract.ReviewModelProvider, string, readonly string[], boolean?])[];
  assert.equal(new Set(history.map(([, name]) => name)).size, history.length);
  for (const { provider, model } of [...full, ...approach]) {
    assert.ok(history.some(([owner, , models]) => owner === provider && models.includes(model)), model);
  }
  for (const [provider, name, models, whenAlone = false] of history) for (const model of models) {
    for (const family of ["review", "approach"] as const) {
      const id = reviewSeatIdentity(family, provider, model, "low").id;
      const read = contract.parseReviewSeatId(id, family);
      assert.equal(read?.kind, "reviewer", id);
      assert.deepEqual([read.name, read.whenAlone], [name, family === "review" && whenAlone], id);
    }
  }
});

void test("the retired paid Gemini reviewer remains readable but cannot be enabled", () => {
  const defaults = defaultReviewModelSettings();
  const paid = { provider: "gemini", model: "gemini-4-neon", effort: "xhigh", on: true };
  const full = defaults.full.filter((row) => row.provider !== paid.provider || row.model !== paid.model);
  for (const on of [true, false]) {
    const document = { ...defaults, full: [...full, { ...paid, on }] };
    const snapshot = { document, savedBy: "director", savedAt: "2026-12-31T16:00:00.000Z" };
    const file = { ...snapshot, previous: snapshot, saveId: "687bb8ba-f588-4f75-bf7a-d883016afe53" };
    assert.deepEqual(reviewModelSettingsFileSchema.parse(JSON.parse(JSON.stringify(file))), file);
    assert.equal(contract.reviewModelSettingsSaveSchema.safeParse({ revision: "unset", document }).success, !on);
  }
  assert.equal(defaults.full.some(row => row.provider === paid.provider && row.model === paid.model && row.effort === paid.effort), false);
  assert.ok(contract.parseReviewSeatId("gemini-4-neon"));
});

void test("review settings provenance keeps each source's revision", () => {
  const readAt = "2026-12-31T12:00:00.000Z";
  const revision = "a".repeat(64);
  const parse = (value: unknown) => contract.reviewSettingsUsedSchema.safeParse(value);
  assert.equal(parse({ source: "host", revision, readAt }).success, true);
  assert.equal(parse({ source: "saved-copy", revision: "unset", readAt }).success, true);
  assert.equal(parse({ source: "default", revision: "unset", readAt }).success, true);
  assert.equal(parse({ source: "host", revision: "unset", readAt }).success, false);
  assert.equal(parse({ source: "default", revision, readAt }).success, false);
  assert.equal(parse({ source: "host", revision }).success, false);
});

void test("historical reviewer IDs retain their names, companies and reading roles", () => {
  const expected: readonly (readonly [readonly string[], string, string, boolean])[] = [
    [["codex", "codex-exec-review", "codex-gpt-6.0-astra", "codex-gpt-6.1-sol", "codex-gpt-6.2-sol"], "codex", "openai", false],
    [["codex-gpt-6.1-terra"], "codex-terra", "openai", false],
    [["sonnet"], "sonnet", "anthropic", false], [["opus", "claude-opus"], "opus", "anthropic", false],
    [["conventions"], "conventions", "anthropic", false],
    [["neon-agy"], "gemini-neon", "google", false],
    [["gemini", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash"], "gemini-neon", "google", true],
    [["hydrogen-agy", "gemini-4-hydrogen"], "gemini-hydrogen", "google", false],
    [["gemini-helium", "gemini-helium-minimal", "gemini-helium-low", "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh"], "gemini-helium", "google", false],
    [["glm", "glm-5.3", "glm-5.4", "glm-gw", "glm-5.3-onprem"], "glm", "zhipu", true],
    [["deepseek-gw", "deepseek-v4.1-gw", "deepseek-v4.1-1017-gw", "deepseek-v4-flash-0731", "deepseek-v4.1-flash-1214-gw"], "deepseek", "deepseek", true],
    [["kimi", "kimik3", "kimik3-gw", "kimi-k3:native-moonshot", "kimi-k3.1-pro-gw"], "kimi", "moonshot", true],
    [["minimax", "minimax-m3.1-flash-gw"], "minimax", "minimax", true],
    [["ember1-gw", "ergo-1.0-gw"], "ember", "ember", true], [["qwen3.8-gw"], "qwen", "alibaba", true],
    [["musewonder-1.0", "musewonder-full-1.0"], "muse", "meta", false],
    [["musespark", "musespark-1.2", "musespark-1.2-contributor", "musespark-1.3-contributor"], "muse", "meta", true],
    [["muse-ember-1.1"], "muse-ember", "meta", false],
    [["grok", "grok-4.6", "grok-4.7"], "grok", "xai", false], [["grok-4.7-gw"], "grok", "xai", true],
    [["mimo-v2.6-pro-rl"], "mimo", "xiaomi", true],
  ];
  const named = contract.parseReviewSeatId("glm-5.3", "review");
  assert.equal(named?.kind, "legacy");
  if (named?.kind === "legacy") assert.deepEqual([named.model, named.effort], [null, null]);
  for (const [id, name, company, readsFolder] of [
    ["claude-fable", "claude-fable", "anthropic", false], ["gemini-neon", "gemini-neon", "google", true],
    ["muse-ember", "muse-ember", "meta", false], ["qwen3.8", "qwen3.8", "alibaba", true],
  ] as const) {
    const parsed = contract.parseReviewSeatId(id, "approach");
    assert.ok(parsed && parsed.kind !== "conventions", id);
    assert.deepEqual([parsed.name, parsed.company, parsed.readsFolder], [name, company, readsFolder], id);
  }
  for (const [ids, name, company, readsFolder] of expected) for (const id of ids) {
    const parsed = contract.parseReviewSeatId(id, "review");
    assert.ok(parsed, id);
    assert.deepEqual([parsed.name, parsed.company, parsed.kind === "conventions" ? false : parsed.readsFolder], [name, company, readsFolder], id);
  }
});

void test("Claude's Fable alias identifies Anthropic with or without its context suffix", () => {
  assert.equal(companyOf("fable"), "anthropic");
  assert.equal(companyOf("fable[1m]"), "anthropic");
});

void test("Grok 5 has fixed versioned identities independent of a model ID", () => {
  for (const [family, id] of [
    ["review", "review.grok-5.v1"], ["approach", "approach.grok-5.v1"],
  ] as const) {
    const identity = reviewSeatIdentity(family, "grok-5");
    assert.deepEqual([identity.id, identity.name, identity.company, identity.scoreKey, identity.label, identity.optionalWithoutVerdict],
      [id, "grok-5", "xai", "review.grok-5.v1", "Grok 5", true]);
    assert.deepEqual(contract.parseReviewSeatId(id, family), identity);
    assert.equal(contract.parseReviewSeatId(id, family === "review" ? "approach" : "review"), undefined);
  }
  assert.equal(contract.parseReviewSeatId("review.grok-5.v2"), undefined);
  assert.equal(contract.parseReviewSeatId("grok-5")?.name, "grok-5");
});

void test("the gateway route accepts only known review companies", () => {
  const yoCompanies = ["openai", "anthropic", "google", "zhipu", "deepseek", "moonshot",
    "minimax", "ember", "alibaba", "meta", "xiaomi"];
  assert.deepEqual(["xai", ...yoCompanies].sort(), Object.keys(REVIEW_COMPANY_NAMES).sort());
  assert.equal(contract.reviewGatewayRoute("xai"), "model-gateway");
  for (const company of yoCompanies) {
    assert.equal(contract.reviewGatewayRoute(company), "yo", company);
  }
  for (const company of ["", "unknown", "constructor"]) {
    assert.throws(() => contract.reviewGatewayRoute(company), RangeError);
  }
});
