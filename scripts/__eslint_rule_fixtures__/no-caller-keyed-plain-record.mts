function readCallerKeyedRecord(callerKey: string, value: string): string {
  const record: Record<string, string> = {};
  record[callerKey] = value;
  return record[callerKey];
}

console.log(readCallerKeyedRecord("fixture-key", "fixture-value"));
