## Context

The work is in agent-config. The plan stands here because the Tracked work board reads plans from this repository.

## Goals / Non-Goals

**Goals:** every open ticket of the project "Agent setup cleanup" has a row, and a ticket that can't start says why.

**Non-Goals:** the finished points of the audit. They are in Linear and in agent-config's history.

## Decisions

**1. GitHub is the gate for a public repository.** Its free machines run every check on each push, so running the same checks on an agent's computer first only makes other work wait. The operator decided this on Sep 29, 2026 ("Let CI be the gate") and again on Dec 27, 2026. A private repository keeps its local checks.

**2. The rule stands in one place.** The other texts point to it, and a test fails when one of them orders a wide local run again.

**3. A machine with a gateway never falls back to a key.** `GEMINI_API_KEY` is for a machine without one.

## Risks / Trade-offs

- A mistake that only a wide run shows is now found on GitHub, some minutes after the push. A merge still needs the green result for the exact commit.
- The installer still replaces a person's own file on macOS and Linux until 2.2 is built. Its content stays in the install record and can be put back.
