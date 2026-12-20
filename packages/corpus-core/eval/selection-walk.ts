/*
 * The per-tier selection walk (task 2.5, design D1 and D3). The cost order is registered, and
 * written down, before any score is read. The cheapest eligible configuration is the incumbent,
 * and each later one in cost order challenges the current incumbent under `challengerWins`. Every
 * comparison is logged with its intervals.
 *
 * The walk applies one paired 95 percent interval per comparison and carries no family-wise
 * control; the log states the number of comparisons and replacements.
 */
import {createHash} from "node:crypto";

import {challengerWins, type PairedComparison} from "./compare-paired.ts";
import {byCodeUnits} from "./inputs.ts";
import {SelectionError} from "./selection-errors.ts";

export const COST_KEY = ["modelParameters", "dimension", "storedBytes", "listingIndex"] as const;

export interface WalkCandidate {
	readonly name: string;
	readonly adapter: string;
	/** Nominal parameter count; equal-size models fall through to the stored-size keys and then D3's listing. */
	readonly modelParameters: number;
	/** Position in D3's candidate listing for the tier. */
	readonly listingIndex: number;
	readonly dimension: number;
	/** Stored vectors times dimension times four bytes, from the measured row counts. */
	readonly storedBytes: number;
}

export interface CostOrder {
	readonly tier: string;
	readonly key: readonly string[];
	readonly registeredAt: string;
	readonly candidates: readonly WalkCandidate[];
	/** Over the tier, the key and the ordered candidates, so an edited order no longer matches. */
	readonly digest: string;
}

function compareCost(left: WalkCandidate, right: WalkCandidate): number {
	for (const field of COST_KEY) {
		if (left[field] !== right[field]) return left[field] - right[field];
	}
	return byCodeUnits(left.name, right.name);
}

function orderDigest(tier: string, candidates: readonly WalkCandidate[]): string {
	return `sha256:${createHash("sha256").update(JSON.stringify({tier, key: COST_KEY, candidates})).digest("hex")}`;
}

export function registerCostOrder(tier: string, candidates: readonly WalkCandidate[], registeredAt: string): CostOrder {
	const names = new Set(candidates.map((candidate) => candidate.name));
	if (names.size !== candidates.length) throw new SelectionError("INVALID_ARGUMENTS", `the ${tier} candidates repeat a name`);
	const ordered = [...candidates].sort(compareCost);
	return {tier, key: COST_KEY, registeredAt, candidates: ordered, digest: orderDigest(tier, ordered)};
}

/** Refuses a missing order, an order whose digest or sequence is not the registered cost order, or a candidate it does not list. */
export function assertRegisteredOrder(order: CostOrder | null, tier: string): CostOrder {
	if (order === null) throw new SelectionError("COST_ORDER_UNREGISTERED", `no cost order is registered for ${tier}; register it before reading any score`);
	if (order.tier !== tier) throw new SelectionError("COST_ORDER_MISMATCH", `the registered order is for ${order.tier}, not ${tier}`);
	const expected = registerCostOrder(tier, order.candidates, order.registeredAt);
	const sequence = (candidates: readonly WalkCandidate[]) => candidates.map((candidate) => candidate.name).join("\n");
	if (sequence(expected.candidates) !== sequence(order.candidates) || expected.digest !== order.digest) {
		throw new SelectionError("COST_ORDER_MISMATCH", `the ${tier} order on file is not sorted by ${COST_KEY.join(", ")}, or its digest ${order.digest} does not match ${expected.digest}`);
	}
	return order;
}

export interface GateCheck {
	readonly gate: string;
	readonly passed: boolean;
	readonly detail: string;
}

export interface GateOutcome {
	readonly name: string;
	readonly checks: readonly GateCheck[];
	/** Figures logged with the outcome that do not gate. */
	readonly recorded?: readonly string[];
}

export function isEligible(outcome: GateOutcome): boolean {
	return outcome.checks.every((check) => check.passed);
}

export interface WalkStep {
	readonly step: number;
	readonly incumbent: string;
	readonly challenger: string;
	readonly ndcg10: PairedComparison["ndcg10"];
	readonly cappedRecall10: PairedComparison["cappedRecall10"];
	readonly queries: number;
	readonly seed: number;
	readonly replaced: boolean;
}

export interface WalkLog {
	readonly tier: string;
	readonly costOrder: {readonly digest: string; readonly registeredAt: string; readonly key: readonly string[]};
	readonly gates: readonly (GateOutcome & {readonly eligible: boolean})[];
	readonly eligibleInOrder: readonly string[];
	readonly firstIncumbent: string | null;
	readonly steps: readonly WalkStep[];
	readonly comparisons: number;
	readonly replacements: number;
	/** Null when no configuration passed every gate: an explicit empty choice. */
	readonly choice: string | null;
	readonly familyWiseControl: "none";
}

export interface WalkInputs {
	readonly tier: string;
	readonly order: CostOrder | null;
	readonly gates: readonly GateOutcome[];
	readonly compare: (incumbent: string, challenger: string) => PairedComparison;
}

export function runWalk(inputs: WalkInputs): WalkLog {
	const order = assertRegisteredOrder(inputs.order, inputs.tier);
	const gateByName = new Map(inputs.gates.map((outcome) => [outcome.name, outcome]));
	for (const candidate of order.candidates) {
		if (!gateByName.has(candidate.name)) throw new SelectionError("GATE_INPUT_MISSING", `${candidate.name} has no gate outcome`);
	}
	const unlisted = inputs.gates.filter((outcome) => !order.candidates.some((candidate) => candidate.name === outcome.name));
	if (unlisted.length > 0) throw new SelectionError("COST_ORDER_MISMATCH", `${unlisted[0].name} has gate outcomes but is not in the registered order`);
	const eligibleInOrder = order.candidates.map((candidate) => candidate.name).filter((name) => isEligible(gateByName.get(name) as GateOutcome));
	const steps: WalkStep[] = [];
	let incumbent: string | null = eligibleInOrder.length > 0 ? eligibleInOrder[0] : null;
	for (const challenger of eligibleInOrder.slice(1)) {
		const current = incumbent as string;
		const comparison = inputs.compare(current, challenger);
		const replaced = challengerWins(comparison);
		steps.push({
			step: steps.length + 1,
			incumbent: current,
			challenger,
			ndcg10: comparison.ndcg10,
			cappedRecall10: comparison.cappedRecall10,
			queries: comparison.queries,
			seed: comparison.seed,
			replaced,
		});
		if (replaced) incumbent = challenger;
	}
	return {
		tier: inputs.tier,
		costOrder: {digest: order.digest, registeredAt: order.registeredAt, key: order.key},
		gates: order.candidates.map((candidate) => {
			const outcome = gateByName.get(candidate.name) as GateOutcome;
			return {...outcome, eligible: isEligible(outcome)};
		}),
		eligibleInOrder,
		firstIncumbent: eligibleInOrder[0] ?? null,
		steps,
		comparisons: steps.length,
		replacements: steps.filter((step) => step.replaced).length,
		choice: incumbent,
		familyWiseControl: "none",
	};
}
