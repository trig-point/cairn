import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { AGENT_NAME_PATTERN } from "@cairn/contract";

import {
  committedAgentName,
  normalizeAgentNameInput,
} from "../src/shared/agentNameInput.ts";

const propertyRunCount = 500;

// Weighted toward the characters the rule cares about, so short strings hit every branch.
const typedCharacter = fc.oneof(
  fc.constantFrom(" ", "\t", "-", "_", "0", "7", "a", "z", "A", "Z", "!", ".", "/", "é"),
  fc.string({ minLength: 1, maxLength: 1 }),
);
const typedText = fc.array(typedCharacter, { maxLength: 48 }).map((characters) => characters.join(""));

void test("the committed name is empty or matches the agent name rule", () => {
  fc.assert(fc.property(typedText, (rawValue) => {
    const name = committedAgentName(normalizeAgentNameInput(rawValue));
    assert.ok(name === "" || AGENT_NAME_PATTERN.test(name), `${JSON.stringify(rawValue)} gave ${JSON.stringify(name)}`);
  }), { numRuns: propertyRunCount });
});
