type ArgumentPrimitive = string | number | boolean | bigint | null | undefined;

export const asString = (value: unknown): string =>
  String((value as ArgumentPrimitive) ?? "");

export const rawString = (value: unknown): string =>
  `${value as ArgumentPrimitive}`;

export const errorMessage = (error: unknown): string => {
  const message = (error as { message?: unknown }).message;
  return message != null ? rawString(message) : rawString(error);
};
