#!/usr/bin/env node
import process from "node:process";

import type { Rule } from "eslint";

import { inspectNodeTestEntry } from "./web-node-import-closure.mts";

const repositoryRoot = process.cwd();

const webNodeImportClosureRule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep node-run web test import closures resolvable by Node and free of TSX modules.",
    },
    schema: [],
    messages: {
      invalidNodeImportClosure:
        "Node import closure violation at {{importerPath}}:{{line}} for {{specifier}}: {{reason}}",
    },
  },
  create(context) {
    return {
      Program(programNode): void {
        const findings = inspectNodeTestEntry(context.filename, repositoryRoot);
        for (const finding of findings) {
          context.report({
            node: programNode,
            messageId: "invalidNodeImportClosure",
            data: {
              importerPath: finding.importerPath,
              line: finding.line,
              specifier: finding.specifier,
              reason: finding.reason,
            },
          });
        }
      },
    };
  },
};

export default webNodeImportClosureRule;
