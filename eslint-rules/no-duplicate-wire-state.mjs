const WIRE_STATE_VALUES = new Set([
  "waiting",
  "blocked",
  "question",
  "running",
  "starting",
]);

// Matching four of five values catches near-complete copies while working within the UI's three-value assignment vocabulary.
const MIN_DUPLICATED_WIRE_STATES = 4;

function isContractPath(fileName) {
  const normalizedFileName = fileName.replaceAll("\\", "/");
  return (
    normalizedFileName === "packages/contract" ||
    normalizedFileName.startsWith("packages/contract/") ||
    normalizedFileName.includes("/packages/contract/")
  );
}

function unwrapTypeNode(typeNode) {
  let currentNode = typeNode;
  while (currentNode?.type === "TSParenthesizedType") {
    currentNode = currentNode.typeAnnotation;
  }
  return currentNode;
}

function unwrapExpression(expressionNode) {
  let currentNode = expressionNode;
  while (
    currentNode?.type === "TSAsExpression" ||
    currentNode?.type === "TSTypeAssertion" ||
    currentNode?.type === "TSSatisfiesExpression"
  ) {
    currentNode = currentNode.expression;
  }
  return currentNode;
}

function readStringLiteralValue(literalNode) {
  if (
    (literalNode?.type !== "Literal" && literalNode?.type !== "StringLiteral") ||
    typeof literalNode.value !== "string"
  ) {
    return undefined;
  }
  return literalNode.value;
}

function readStringLiteralTypeValue(typeNode) {
  const unwrappedTypeNode = unwrapTypeNode(typeNode);
  if (unwrappedTypeNode?.type !== "TSLiteralType") return undefined;
  return readStringLiteralValue(unwrappedTypeNode.literal);
}

function duplicatedWireStates(values) {
  return [...new Set(values.filter((value) => WIRE_STATE_VALUES.has(value)))].sort();
}

function findDefinitionName(node) {
  let currentNode = node.parent;
  while (currentNode !== null && currentNode !== undefined) {
    if (currentNode.type === "TSTypeAliasDeclaration") {
      return currentNode.id.name;
    }
    if (
      currentNode.type === "VariableDeclarator" &&
      currentNode.id.type === "Identifier"
    ) {
      return currentNode.id.name;
    }
    if (
      currentNode.type === "TSPropertySignature" &&
      currentNode.key.type === "Identifier"
    ) {
      return currentNode.key.name;
    }
    currentNode = currentNode.parent;
  }
  return "inline wire state definition";
}

function reportDuplicate(context, node, name, states) {
  if (states.length < MIN_DUPLICATED_WIRE_STATES) return;
  context.report({
    node,
    messageId: "duplicateWireState",
    data: { name, states: states.join(", ") },
  });
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow near-complete inline copies of the @cairn/contract agent wire state vocabulary outside the contract package.",
    },
    schema: [],
    messages: {
      duplicateWireState:
        "'{{name}}' duplicates @cairn/contract wire states: {{states}}. Use the contract-owned type instead of redefining the wire state vocabulary.",
    },
  },
  create(context) {
    if (isContractPath(context.getFilename())) return {};

    return {
      TSUnionType(node) {
        const states = duplicatedWireStates(
          node.types.map(readStringLiteralTypeValue).filter(
            (value) => value !== undefined,
          ),
        );
        reportDuplicate(context, node, findDefinitionName(node), states);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") return;
        const arrayNode = unwrapExpression(node.init);
        if (arrayNode?.type !== "ArrayExpression") return;

        const states = duplicatedWireStates(
          arrayNode.elements
            .map((elementNode) => readStringLiteralValue(elementNode))
            .filter((value) => value !== undefined),
        );
        reportDuplicate(context, arrayNode, node.id.name, states);
      },
    };
  },
};
