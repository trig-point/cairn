import ts from "typescript";

function containsNumberType(type) {
  if (!type) return false;
  if (type.isUnion() || type.isIntersection()) {
    return type.types.some((member) => containsNumberType(member));
  }
  return (type.getFlags() & ts.TypeFlags.NumberLike) !== 0;
}

function isInoKey(node) {
  if (node.type === "Literal") return node.value === "ino";
  if (node.type === "TemplateLiteral") {
    return node.expressions.length === 0 && node.quasis[0]?.value.cooked === "ino";
  }
  return false;
}

function isInoMember(node) {
  if (node.computed) return isInoKey(node.property);
  return node.property.type === "Identifier" && node.property.name === "ino";
}

function isInoProperty(node) {
  if (node.computed) return isInoKey(node.key);
  return node.key.type === "Identifier" && node.key.name === "ino";
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow reading `ino` with type number; use `{ bigint: true }` so Windows file IDs stay exact.",
    },
    schema: [],
    messages: {
      roundedIno: "`ino` has type `number`, which rounds Windows file IDs beyond MAX_SAFE_INTEGER; pass `{ bigint: true }` so `ino` is `bigint`.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services?.program?.getTypeChecker();
    const toTsNode = services?.esTreeNodeToTSNodeMap;
    // Without type information (for example untyped pre-push lint), this rule cannot see any types and reports nothing.
    if (!checker || !toTsNode) return {};

    const reportIfNumber = (reportNode, typeNode) => {
      const tsNode = toTsNode.get(typeNode);
      if (!tsNode) return;
      const type = checker.getTypeAtLocation(tsNode);
      if (containsNumberType(type)) {
        context.report({ node: reportNode, messageId: "roundedIno" });
      }
    };

    return {
      MemberExpression(node) {
        if (isInoMember(node)) reportIfNumber(node, node);
      },
      "ObjectPattern > Property"(node) {
        if (!isInoProperty(node)) return;
        const target = node.value.type === "AssignmentPattern" ? node.value.left : node.value;
        reportIfNumber(node, target);
      },
    };
  },
};

export default rule;
