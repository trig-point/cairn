import {describe, expect, it} from "vitest";
import { nearestSlugs, type SlugCandidate} from "./slug-match";

const TOPICS: SlugCandidate[] = [
	{slug: "personal-finance", title: "Personal Finance"},
	{slug: "politics", title: "Politics"},
	{slug: "macroeconomics", title: "Macroeconomics"},
	{slug: "home-automation", title: "Home Automation"},
];

describe("nearestSlugs", () => {
	it("suggests the near-miss for a long typo'd query", () => {
		expect(nearestSlugs("macro-economics", TOPICS)).toContain("macroeconomics");
	});

	it("matches on the humanized title, not just the slug", () => {
		// query close to the title "Personal Finance" but not the kebab slug
		expect(nearestSlugs("personalfinance", TOPICS)).toContain("personal-finance");
	});

	it("returns nothing for an unrelated long query (caller falls back to full list)", () => {
		expect(nearestSlugs("quantum-gardening", TOPICS)).toEqual([]);
	});

	it("uses prefix/one-edit for short queries instead of noisy trigrams", () => {
		// "econ" is a prefix of no slug but one-edit/prefix logic shouldn't fire on
		// unrelated slugs; "poli" is a prefix of "politics".
		expect(nearestSlugs("poli", TOPICS)).toEqual(["politics"]);
	});
});
