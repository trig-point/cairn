## Why

The agents that build Cairn work by the instructions, skills and scripts in agent-config. An audit on Dec 26, 2026 found 40 places where those were too long, contradicted each other or no longer matched the code, and the operator approved all 40. Most are done. This plan holds the tickets that are still open, so that each one shows what it waits for.

## What Changes

- In a public repository whose checks run on GitHub's own machines, an agent runs only the test files it touched before it pushes. The benchmark of Cairn's old push check goes.
- One name is left for a Gemini key, for a machine without a model gateway.
- The installer leaves a person's own file alone on every system.
- One long skill gets shorter, and its details load only when they are needed.

## Capabilities

### New Capabilities

- `agent-setup`: what the instructions, keys, installer and skills in agent-config must hold after the cleanup.

### Modified Capabilities

_none_

## Impact

Code and text in agent-config. Nothing in Cairn's packages changes.
