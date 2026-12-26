export type MessageDirection = "client-to-server" | "server-to-client";

type FieldOptions = {
  readonly optional?: boolean;
  readonly nullable?: boolean;
};

type StringFieldDefinition = FieldOptions & {
  readonly kind: "string";
  readonly minLength?: number;
  readonly pattern?: string;
};

type NumberFieldDefinition = FieldOptions & {
  readonly kind: "number" | "integer";
  readonly min?: number;
  readonly max?: number;
  readonly values?: readonly [number, ...number[]];
};

type BooleanFieldDefinition = FieldOptions & {
  readonly kind: "boolean";
};

type Base64FieldDefinition = FieldOptions & {
  readonly kind: "base64";
};

type LiteralFieldDefinition = FieldOptions & {
  readonly kind: "literal";
  readonly value: string | boolean;
};

type EnumFieldDefinition = FieldOptions & {
  readonly kind: "enum";
  readonly values: readonly [string, ...string[]];
};

type ArrayFieldDefinition = FieldOptions & {
  readonly kind: "array";
  readonly items: FieldDefinition;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly maxJsonBytes?: number;
};

type SchemaFieldDefinition = FieldOptions & {
  readonly kind: "schema";
  readonly module: string;
  readonly schema: string;
  readonly type: string;
};

type ObjectFieldDefinition = FieldOptions & {
  readonly kind: "object";
  readonly fields: FieldTable;
  readonly refinements?: readonly RefinementDefinition[];
};

// One object per discriminator value. Variants reject keys they do not declare, so a field that
// belongs to one state cannot ride along on another.
type UnionFieldDefinition = FieldOptions & {
  readonly kind: "union";
  readonly discriminator: string;
  readonly variants: { readonly [discriminatorValue: string]: FieldTable };
};

export type FieldDefinition =
  | StringFieldDefinition
  | NumberFieldDefinition
  | BooleanFieldDefinition
  | Base64FieldDefinition
  | LiteralFieldDefinition
  | EnumFieldDefinition
  | ArrayFieldDefinition
  | SchemaFieldDefinition
  | ObjectFieldDefinition
  | UnionFieldDefinition;

export type FieldTable = {
  readonly [fieldName: string]: FieldDefinition;
};

export type RefinementValue = string | number | boolean | null;

export type RefinementCondition = {
  readonly field: string;
  readonly operator: "equals" | "not-equals";
  readonly value: RefinementValue;
};

export type RefinementDefinition =
  | {
      readonly kind: "field-nullability";
      readonly field: string;
      readonly when: RefinementCondition;
      // "null" requires an explicit null, so it cannot match an omitted optional field.
      // "absent-or-null" handles that case: it fails only on a value.
      readonly requirement: "non-null" | "null" | "absent-or-null";
    }
  | {
      readonly kind: "field-order";
      readonly lowerField: string;
      readonly upperField: string;
    };

export type MessageDefinition = {
  readonly direction: MessageDirection;
  readonly unknownKeys?: "strict";
  readonly fields: FieldTable;
  readonly variants?: readonly [FieldTable, FieldTable, ...FieldTable[]];
  readonly variantDiscriminator?: string;
  readonly refinements?: readonly RefinementDefinition[];
};

export type WireMessageTable = {
  readonly [messageType: string]: MessageDefinition;
};

export const askLabelField = { kind: "string", pattern: "^(?=.{1,120}$).*\\S.*$" } as const;
export const utcMillisecondTimestampField = { kind: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" } as const;
