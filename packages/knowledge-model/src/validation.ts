export interface ContractValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}

export class ContractValidationError extends Error {
  readonly issues: readonly ContractValidationIssue[];

  constructor(message: string, issues: readonly ContractValidationIssue[]) {
    super(`${message}: ${issues.map((issue) => issue.message).join("; ")}`);
    this.name = "ContractValidationError";
    this.issues = Object.freeze([...issues]);
  }
}

export function validationIssue(
  code: string,
  message: string,
  field?: string,
): ContractValidationIssue {
  return field === undefined ? {code, message} : {code, message, field};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertExactFields(
  value: Record<string, unknown>,
  expectedFields: readonly string[],
  contractName = "identity event",
): void {
  const expected = new Set(expectedFields);
  const missingFields = expectedFields.filter((field) => !Object.hasOwn(value, field));
  const unknownFields = Reflect.ownKeys(value)
    .map((field) => String(field))
    .filter((field) => !expected.has(field));
  if (missingFields.length === 0 && unknownFields.length === 0) return;
  throw new ContractValidationError(`invalid ${contractName}`, [
    ...missingFields.map((field) =>
      validationIssue("missing-event-field", `${contractName} field ${field} is required`, field)
    ),
    ...unknownFields.map((field) =>
      validationIssue("unknown-event-field", `${contractName} field ${field} is not allowed`, field)
    ),
  ]);
}
