import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  wireMessageTable,
  type FieldDefinition,
  type FieldTable,
  type MessageDefinition,
  type RefinementCondition,
  type RefinementDefinition,
  type WireMessageTable,
} from "../src/message-table.ts";
import { renderGuideTerms } from "./guide-terms.mts";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const generatedDirectory = join(packageDirectory, "src", "generated");
const base64Pattern =
  "/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/";

export type GeneratedFiles = ReadonlyMap<string, string>;

/** Each variant's own table, led by the discriminator as a literal. */
function unionVariantTables(fieldDefinition: Extract<FieldDefinition, { kind: "union" }>): FieldTable[] {
  const variantEntries = Object.entries(fieldDefinition.variants);
  if (variantEntries.length < 2) {
    throw new Error(`A union field needs at least two variants, got ${String(variantEntries.length)}`);
  }
  return variantEntries.map(([discriminatorValue, variantFields]) => ({
    [fieldDefinition.discriminator]: { kind: "literal", value: discriminatorValue },
    ...variantFields,
  }));
}

function assertNever(unexpectedValue: never): never {
  throw new Error(`Unsupported field definition: ${JSON.stringify(unexpectedValue)}`);
}

function renderTypeName(messageType: string): string {
  const segments = messageType.split(/[^A-Za-z0-9]+/).filter((segment) => segment.length > 0);
  const typeName = segments
    .map((segment) => `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`)
    .join("");
  if (typeName.length === 0) {
    throw new Error(`Cannot create a type name for message ${messageType}`);
  }
  return `${typeName}Message`;
}

function renderSchemaName(messageType: string): string {
  const typeName = renderTypeName(messageType).replace(/Message$/, "");
  return `${typeName.charAt(0).toLowerCase()}${typeName.slice(1)}Schema`;
}

function renderValidatorName(messageType: string): string {
  return `${renderSchemaName(messageType).replace(/Schema$/, "")}Validator`;
}

function renderPropertyName(fieldName: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fieldName)
    ? fieldName
    : JSON.stringify(fieldName);
}

// One name per line, so two branches that each add one do not edit the same line.
function renderNameLines(names: string[]): string {
  return names.map((name) => `  ${name},`).join("\n");
}

function renderUnionType(name: string, members: string[]): string {
  return `export type ${name} =\n${members.map((member) => `  | ${member}`).join("\n")};`;
}

function schemaImports(messageTable: WireMessageTable, name: "type" | "schema"): string[] {
  const imports = new Map<string, Set<string>>();
  function visit(fields: FieldTable): void {
    for (const field of Object.values(fields)) {
      if (field.kind === "schema") {
        const symbols = imports.get(field.module) ?? new Set<string>();
        symbols.add(field[name]);
        imports.set(field.module, symbols);
      } else if (field.kind === "object") visit(field.fields);
      else if (field.kind === "array") visit({ item: field.items });
      else if (field.kind === "union") {
        for (const variant of Object.values(field.variants)) visit(variant);
      }
    }
  }
  for (const message of Object.values(messageTable)) {
    visit(message.fields);
    for (const variant of message.variants ?? []) visit(variant);
  }
  const keyword = name === "type" ? "import type" : "import";
  return [...imports].map(([modulePath, symbols]) =>
    `${keyword} {\n${renderNameLines([...symbols])}\n} from ${JSON.stringify(modulePath)};`);
}

function renderType(fieldDefinition: FieldDefinition, indentLevel: number): string {
  let typeExpression: string;
  switch (fieldDefinition.kind) {
    case "string":
    case "base64":
      typeExpression = "string";
      break;
    case "number":
    case "integer":
      typeExpression = fieldDefinition.values?.join(" | ") ?? "number";
      break;
    case "boolean":
      typeExpression = "boolean";
      break;
    case "literal":
      typeExpression = JSON.stringify(fieldDefinition.value);
      break;
    case "enum":
      typeExpression = fieldDefinition.values.map((value) => JSON.stringify(value)).join(" | ");
      break;
    case "array":
      typeExpression = `Array<${renderType(fieldDefinition.items, indentLevel)}>`;
      break;
    case "schema":
      typeExpression = fieldDefinition.type;
      break;
    case "object":
      typeExpression = renderObjectType(fieldDefinition.fields, indentLevel);
      break;
    case "union":
      typeExpression = `(${unionVariantTables(fieldDefinition)
        .map((variantFields) => renderObjectType(variantFields, indentLevel))
        .join(" | ")})`;
      break;
    default:
      return assertNever(fieldDefinition);
  }
  return fieldDefinition.nullable === true ? `${typeExpression} | null` : typeExpression;
}

function renderObjectType(fieldTable: FieldTable, indentLevel: number): string {
  if (Object.keys(fieldTable).length === 0) return "Record<string, never>";
  const propertyIndent = "  ".repeat(indentLevel + 1);
  const closingIndent = "  ".repeat(indentLevel);
  const fields = Object.entries(fieldTable).map(([fieldName, fieldDefinition]) => {
    const optionalMarker = fieldDefinition.optional === true ? "?" : "";
    const fieldType = renderType(fieldDefinition, indentLevel + 1);
    const optionalType = fieldDefinition.optional === true ? `${fieldType} | undefined` : fieldType;
    return `${propertyIndent}${renderPropertyName(fieldName)}${optionalMarker}: ${optionalType};`;
  });
  return ["{", ...fields, `${closingIndent}}`].join("\n");
}

function renderTypes(messageTable: WireMessageTable): string {
  const messageEntries = Object.entries(messageTable);
  const messageDeclarations = messageEntries.map(([messageType, messageDefinition]) => {
    const typeName = renderTypeName(messageType);
    const messageTypeExpression = messageDefinition.variants === undefined
      ? renderObjectType(messageDefinition.fields, 0)
      : messageDefinition.variants
          .map((variant) => renderObjectType({ ...messageDefinition.fields, ...variant }, 0))
          .join(" | ");
    return [
      `export type ${typeName} = ${messageTypeExpression};`,
      "",
    ].join("\n");
  });
  const clientTypeNames = messageEntries
    .filter(([, messageDefinition]) => messageDefinition.direction === "client-to-server")
    .map(([messageType]) => renderTypeName(messageType));
  const serverTypeNames = messageEntries
    .filter(([, messageDefinition]) => messageDefinition.direction === "server-to-client")
    .map(([messageType]) => renderTypeName(messageType));
  return [
    ...schemaImports(messageTable, "type"),
    ...messageDeclarations,
    renderUnionType("ClientMessage", clientTypeNames),
    renderUnionType("ServerMessage", serverTypeNames),
    "export type WireMessage = ClientMessage | ServerMessage;",
    "export type ClientMessageType = ClientMessage[\"type\"];",
    "export type ServerMessageType = ServerMessage[\"type\"];",
    "export type WireMessageType = WireMessage[\"type\"];",
    "",
  ].join("\n");
}

function renderZodNumber(fieldDefinition: Extract<FieldDefinition, { kind: "number" | "integer" }>): string {
  if (fieldDefinition.values !== undefined) return `zod.literal([${fieldDefinition.values.join(", ")}])`;
  let schemaExpression = "zod.number()";
  if (fieldDefinition.kind === "integer") schemaExpression += ".int()";
  if (fieldDefinition.min !== undefined) schemaExpression += `.min(${fieldDefinition.min})`;
  if (fieldDefinition.max !== undefined) schemaExpression += `.max(${fieldDefinition.max})`;
  return schemaExpression;
}

function renderZodField(fieldDefinition: FieldDefinition, indentLevel: number): string {
  let schemaExpression: string;
  switch (fieldDefinition.kind) {
    case "string":
      schemaExpression = "zod.string()";
      if (fieldDefinition.minLength !== undefined) {
        schemaExpression += `.min(${fieldDefinition.minLength})`;
      }
      if (fieldDefinition.pattern !== undefined) {
        schemaExpression += `.regex(new RegExp(${JSON.stringify(fieldDefinition.pattern)}, "u"))`;
      }
      break;
    case "base64":
      schemaExpression = `zod.string().regex(${base64Pattern}, "Expected base64-encoded bytes")`;
      break;
    case "number":
    case "integer":
      schemaExpression = renderZodNumber(fieldDefinition);
      break;
    case "boolean":
      schemaExpression = "zod.boolean()";
      break;
    case "literal":
      schemaExpression = `zod.literal(${JSON.stringify(fieldDefinition.value)})`;
      break;
    case "enum":
      schemaExpression = `zod.enum([${fieldDefinition.values
        .map((value) => JSON.stringify(value))
        .join(", ")}])`;
      break;
    case "array":
      schemaExpression = `zod.array(${renderZodField(fieldDefinition.items, indentLevel)})`;
      if (fieldDefinition.minItems !== undefined) {
        schemaExpression += `.min(${fieldDefinition.minItems})`;
      }
      if (fieldDefinition.maxItems !== undefined) {
        schemaExpression += `.max(${fieldDefinition.maxItems})`;
      }
      if (fieldDefinition.maxJsonBytes !== undefined) {
        const limit = fieldDefinition.maxJsonBytes;
        schemaExpression += `.refine((items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= ${limit}, "Entries must fit in ${limit} UTF-8 bytes")`;
      }
      break;
    case "schema":
      schemaExpression = fieldDefinition.schema;
      break;
    case "object":
      schemaExpression = renderZodObject(
        fieldDefinition.fields,
        indentLevel,
        fieldDefinition.refinements,
      );
      break;
    case "union":
      schemaExpression = `zod.discriminatedUnion(${JSON.stringify(fieldDefinition.discriminator)}, [${unionVariantTables(
        fieldDefinition,
      )
        .map((variantFields) => renderZodObject(variantFields, indentLevel, [], "strict"))
        .join(", ")}])`;
      break;
    default:
      return assertNever(fieldDefinition);
  }
  if (fieldDefinition.nullable === true) {
    schemaExpression += ".nullable()";
  }
  return fieldDefinition.optional === true ? `${schemaExpression}.optional()` : schemaExpression;
}

function renderRefinementCondition(
  refinementCondition: RefinementCondition,
  messageVariableName: string,
): string {
  const conditionValue = JSON.stringify(refinementCondition.value);
  const conditionField = `${messageVariableName}[${JSON.stringify(refinementCondition.field)}]`;
  return refinementCondition.operator === "equals"
    ? `${conditionField} === ${conditionValue}`
    : `${conditionField} !== ${conditionValue}`;
}

function renderRefinement(refinement: RefinementDefinition): string {
  if (refinement.kind === "field-order") {
    return [
      `  if (message[${JSON.stringify(refinement.upperField)}] < message[${JSON.stringify(refinement.lowerField)}]) {`,
      "    context.addIssue({",
      '      code: "custom",',
      `      path: [${JSON.stringify(refinement.upperField)}],`,
      `      message: ${JSON.stringify(`${refinement.upperField} must be greater than or equal to ${refinement.lowerField}`)},`,
      "    });",
      "  }",
    ].join("\n");
  }
  const targetField = `message[${JSON.stringify(refinement.field)}]`;
  const invalidValue =
    refinement.requirement === "non-null"
      ? `${targetField} === null || ${targetField} === undefined`
      : refinement.requirement === "null"
        ? `${targetField} !== null`
        : `${targetField} !== null && ${targetField} !== undefined`;
  const conditionDescription = `${refinement.when.field} ${refinement.when.operator} ${JSON.stringify(
    refinement.when.value,
  )}`;
  const failureMessage =
    refinement.requirement === "non-null"
      ? `${refinement.field} must be present when ${conditionDescription}`
      : refinement.requirement === "null"
        ? `${refinement.field} must be null when ${conditionDescription}`
        : `${refinement.field} must be absent or null when ${conditionDescription}`;
  return [
    `  if (${renderRefinementCondition(refinement.when, "message")} && (${invalidValue})) {`,
    "    context.addIssue({",
    '      code: "custom",',
    `      path: [${JSON.stringify(refinement.field)}],`,
    `      message: ${JSON.stringify(failureMessage)},`,
    "    });",
    "  }",
  ].join("\n");
}

function renderZodObject(
  fieldTable: FieldTable,
  indentLevel: number,
  refinements: readonly RefinementDefinition[] = [],
  unknownKeys: "strip" | "strict" = "strip",
): string {
  const propertyIndent = "  ".repeat(indentLevel + 1);
  const closingIndent = "  ".repeat(indentLevel);
  const fields = Object.entries(fieldTable).map(([fieldName, fieldDefinition]) => {
    return `${propertyIndent}${JSON.stringify(fieldName)}: ${renderZodField(
      fieldDefinition,
      indentLevel + 1,
    )}`;
  });
  const objectSchema = [
    "zod.object({",
    ...fields.map((field) => `${field},`),
    `${closingIndent}}).${unknownKeys}()`,
  ].join("\n");
  if (refinements.length === 0) {
    return objectSchema;
  }
  // Separate callbacks keep each generated check within the lint complexity limit.
  return objectSchema + refinements
    .map((refinement) => `.superRefine((message, context) => {\n${renderRefinement(refinement)}\n})`)
    .join("");
}

function renderVariantZodObject(messageDefinition: MessageDefinition): string {
  const variants = messageDefinition.variants;
  if (variants === undefined) {
    return renderZodObject(messageDefinition.fields, 0, messageDefinition.refinements, messageDefinition.unknownKeys);
  }
  if (messageDefinition.variantDiscriminator !== undefined) {
    return `zod.discriminatedUnion(${JSON.stringify(messageDefinition.variantDiscriminator)}, [${variants.map((variant) => renderZodObject({ ...messageDefinition.fields, ...variant }, 0, messageDefinition.refinements)).join(", ")}])`;
  }
  const variantFieldEntries = variants.flatMap((variant) => Object.entries(variant));
  const allFields = Object.assign(
    Object.create(null) as Record<string, FieldDefinition>,
    messageDefinition.fields,
  );
  for (const [fieldName, fieldDefinition] of variantFieldEntries) {
    allFields[fieldName] = { ...fieldDefinition, optional: true };
  }
  const uniqueVariantFieldNames = [...new Set(variantFieldEntries.map(([fieldName]) => fieldName))];
  const matchExpressions = variants.map((variant) => {
    const ownFieldNames = Object.keys(variant);
    const presentChecks = ownFieldNames.map(
      (fieldName) => `message[${JSON.stringify(fieldName)}] !== undefined`,
    );
    const absentChecks = uniqueVariantFieldNames
      .filter((fieldName) => !ownFieldNames.includes(fieldName))
      .map((fieldName) => `message[${JSON.stringify(fieldName)}] === undefined`);
    return `(${[...presentChecks, ...absentChecks].join(" && ")})`;
  });
  const firstVariantField = Object.keys(variants[0])[0];
  if (firstVariantField === undefined) {
    throw new Error("Message variants must each declare at least one field");
  }
  const objectSchema = renderZodObject(allFields, 0, messageDefinition.refinements);
  return `${objectSchema}.superRefine((message, context) => {\n  const variantMatchCount = ${matchExpressions
    .map((expression) => `Number(${expression})`)
    .join(" + ")};\n  if (variantMatchCount !== 1) {\n    context.addIssue({\n      code: "custom",\n      path: [${JSON.stringify(firstVariantField)}],\n      message: "exactly one message address variant must be present",\n    });\n  }\n})`;
}

function renderSchemaDeclarations(
  messageEntries: ReadonlyArray<readonly [string, MessageDefinition]>,
): string[] {
  return messageEntries.map(([messageType, messageDefinition]) => {
    const schemaName = renderSchemaName(messageType);
    const schemaExpression = renderVariantZodObject(messageDefinition);
    if (messageDefinition.variants === undefined) {
      return `export const ${schemaName} = ${schemaExpression};`;
    }
    const typeName = renderTypeName(messageType);
    const validatorName = renderValidatorName(messageType);
    const assertion = messageDefinition.variantDiscriminator === undefined ? ` as zod.ZodType<${typeName}>` : "";
    return `const ${validatorName} = ${schemaExpression};\nexport const ${schemaName}: zod.ZodType<${typeName}> = ${validatorName}${assertion};`;
  });
}

function renderDiscriminatedSchemaName(
  messageType: string,
  messageDefinition: MessageDefinition,
): string {
  return messageDefinition.variants === undefined
    ? renderSchemaName(messageType)
    : renderValidatorName(messageType);
}

function renderTypeConformanceAssertions(
  messageEntries: ReadonlyArray<readonly [string, MessageDefinition]>,
): string[] {
  const messageAssertions = messageEntries.flatMap(([messageType]) => {
    const typeName = renderTypeName(messageType);
    const schemaName = renderSchemaName(messageType);
    const assertionTypeName = `${typeName}Conformance`;
    return [
      `type ${assertionTypeName} = AssertMutuallyAssignable<${typeName}, zod.infer<typeof ${schemaName}>>;`,
      `void (true satisfies ${assertionTypeName});`,
    ];
  });
  return [
    "type AssertMutuallyAssignable<DeclaredType, InferredType> =",
    "  [DeclaredType] extends [InferredType]",
    "    ? [InferredType] extends [DeclaredType]",
    "      ? true",
    "      : never",
    "    : never;",
    "",
    ...messageAssertions,
    "",
    "type WireMessageSchemaMapKeyConformance = AssertMutuallyAssignable<WireMessageType, keyof typeof wireMessageSchemas>;",
    "void (true satisfies WireMessageSchemaMapKeyConformance);",
    "type ClientMessageSchemaTypeConformance = AssertMutuallyAssignable<ClientMessageType, zod.infer<typeof clientMessageSchema>[\"type\"]>;",
    "void (true satisfies ClientMessageSchemaTypeConformance);",
    "type ServerMessageSchemaTypeConformance = AssertMutuallyAssignable<ServerMessageType, zod.infer<typeof serverMessageSchema>[\"type\"]>;",
    "void (true satisfies ServerMessageSchemaTypeConformance);",
    "type WireMessageSchemaTypeConformance = AssertMutuallyAssignable<WireMessageType, zod.infer<typeof wireMessageSchema>[\"type\"]>;",
    "void (true satisfies WireMessageSchemaTypeConformance);",
  ];
}

function renderValidators(messageTable: WireMessageTable): string {
  const messageEntries = Object.entries(messageTable);
  const schemaDeclarations = renderSchemaDeclarations(messageEntries);
  const messageTypeNames = messageEntries.map(([messageType]) => renderTypeName(messageType));
  const schemaMapEntries = messageEntries.map(([messageType]) => {
    const schemaName = renderSchemaName(messageType);
    return `  ${JSON.stringify(messageType)}: ${schemaName},`;
  });
  const clientSchemas = messageEntries
    .filter(([, messageDefinition]) => messageDefinition.direction === "client-to-server")
    .map(([messageType, messageDefinition]) =>
      renderDiscriminatedSchemaName(messageType, messageDefinition),
    );
  const serverSchemas = messageEntries
    .filter(([, messageDefinition]) => messageDefinition.direction === "server-to-client")
    .map(([messageType, messageDefinition]) =>
      renderDiscriminatedSchemaName(messageType, messageDefinition),
    );
  return [
    'import { z as zod } from "zod";',
    ...schemaImports(messageTable, "schema"),
    `import type {\n${renderNameLines([
      ...messageTypeNames,
      "ClientMessage",
      "ClientMessageType",
      "ServerMessage",
      "ServerMessageType",
      "WireMessage",
      "WireMessageType",
    ])}\n} from "./types.ts";`,
    "",
    ...schemaDeclarations,
    "",
    "export const wireMessageSchemas = {",
    ...schemaMapEntries,
    "} as const;",
    "",
    `export const clientMessageSchema: zod.ZodType<ClientMessage> = zod.discriminatedUnion("type", [\n${renderNameLines(clientSchemas)}\n]) as zod.ZodType<ClientMessage>;`,
    `export const serverMessageSchema: zod.ZodType<ServerMessage> = zod.discriminatedUnion("type", [\n${renderNameLines(serverSchemas)}\n]) as zod.ZodType<ServerMessage>;`,
    `export const wireMessageSchema: zod.ZodType<WireMessage> = zod.discriminatedUnion("type", [\n${renderNameLines([
      ...clientSchemas,
      ...serverSchemas,
    ])}\n]) as zod.ZodType<WireMessage>;`,
    "",
    ...renderTypeConformanceAssertions(messageEntries),
    "",
    "export function parseClientMessage(input: unknown): ClientMessage {",
    "  return clientMessageSchema.parse(input);",
    "}",
    "",
    "export function parseServerMessage(input: unknown): ServerMessage {",
    "  return serverMessageSchema.parse(input);",
    "}",
    "",
    "export function parseWireMessage(input: unknown): WireMessage {",
    "  return wireMessageSchema.parse(input);",
    "}",
    "",
  ].join("\n");
}

function renderGeneratedIndex(): string {
  return ['export * from "./types.ts";', 'export * from "./validators.ts";', ""].join("\n");
}

export function renderGeneratedFiles(messageTable: WireMessageTable = wireMessageTable): GeneratedFiles {
  const messageEntries = Object.entries(messageTable);
  const typeNames = messageEntries.map(([messageType]) => renderTypeName(messageType));
  const schemaNames = messageEntries.map(([messageType]) => renderSchemaName(messageType));
  if (new Set(typeNames).size !== typeNames.length) {
    throw new Error("Wire message types produce duplicate TypeScript names");
  }
  if (new Set(schemaNames).size !== schemaNames.length) {
    throw new Error("Wire message types produce duplicate schema names");
  }
  return new Map([
    ["types.ts", renderTypes(messageTable)],
    ["validators.ts", renderValidators(messageTable)],
    ["index.ts", renderGeneratedIndex()],
    ["guide-terms.ts", renderGuideTerms()],
  ]);
}

export function findGeneratedDrift(expectedFiles: GeneratedFiles): string[] {
  let actualFileNames: string[];
  try {
    actualFileNames = readdirSync(generatedDirectory).sort();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [...expectedFiles.keys()].map((fileName) => `${fileName}: missing`);
    }
    throw error;
  }
  const expectedFileNames = [...expectedFiles.keys()].sort();
  const differences: string[] = [];
  for (const fileName of expectedFileNames) {
    const expectedContent = expectedFiles.get(fileName);
    if (expectedContent === undefined) {
      throw new Error(`Generated output missing in memory: ${fileName}`);
    }
    const generatedFilePath = join(generatedDirectory, fileName);
    let actualContent: string;
    try {
      actualContent = readFileSync(generatedFilePath, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        differences.push(`${fileName}: missing`);
        continue;
      }
      throw error;
    }
    if (actualContent !== expectedContent) {
      differences.push(`${fileName}: differs from fresh generation`);
    }
  }
  for (const fileName of actualFileNames) {
    if (!expectedFiles.has(fileName)) {
      differences.push(`${fileName}: unexpected generated file`);
    }
  }
  return differences;
}

export { generatedDirectory };
