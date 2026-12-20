function firstFixtureFunction(fixtureInput: string): string {
  const trimmedInput = fixtureInput.trim();
  const normalizedInput = trimmedInput.toLowerCase();
  return normalizedInput;
}

function secondFixtureFunction(fixtureInput: string): string {
  const trimmedInput = fixtureInput.trim();
  const normalizedInput = trimmedInput.toLowerCase();
  return normalizedInput;
}

console.log(firstFixtureFunction("fixture"), secondFixtureFunction("fixture"));
