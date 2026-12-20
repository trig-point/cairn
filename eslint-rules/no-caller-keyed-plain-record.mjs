function unwrapReadonly(typeNode) {
  if (
    typeNode?.type === "TSTypeReference" &&
    typeNode.typeName.type === "Identifier" &&
    typeNode.typeName.name === "Readonly"
  ) {
    return (typeNode.typeArguments ?? typeNode.typeParameters)?.params[0];
  }
  return typeNode;
}

function isStringKeyRecordAnnotation(typeAnnotation) {
  const typeNode = unwrapReadonly(typeAnnotation);
  if (typeNode?.type !== "TSTypeReference" || typeNode.typeName.type !== "Identifier") return false;
  if (typeNode.typeName.name !== "Record") return false;
  const keyParam = (typeNode.typeArguments ?? typeNode.typeParameters)?.params[0];
  return keyParam?.type === "TSStringKeyword";
}

function isUnsafeComputedAccess(reference) {
  const parent = reference.identifier.parent;
  if (parent?.type !== "MemberExpression" || parent.object !== reference.identifier || !parent.computed) {
    return false;
  }
  if (parent.property.type !== "Literal") return true;
  // __proto__ triggers the prototype setter as a literal as well as a dynamic key.
  return parent.property.value === "__proto__";
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow a plain-object-literal Record<string, T> binding that is indexed with a dynamic key; use Map or Object.create(null) instead.",
    },
    schema: [],
    messages: {
      dynamicIndexOnPlainRecord:
        "'{{name}}' is a Record<string, T> built on a plain object literal and indexed with a dynamic key. A caller-supplied '__proto__' key silently vanishes into the prototype instead of erroring. Use `Map`, or `Object.create(null) as Record<string, T>` at a serialization boundary.",
    },
  },
  create(context) {
    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") return;
        if (!isStringKeyRecordAnnotation(node.id.typeAnnotation?.typeAnnotation)) return;
        if (node.init?.type !== "ObjectExpression") return;

        const [variable] = context.sourceCode.getDeclaredVariables(node);
        if (!variable?.references.some(isUnsafeComputedAccess)) return;

        context.report({ node, messageId: "dynamicIndexOnPlainRecord", data: { name: node.id.name } });
      },
    };
  },
};
