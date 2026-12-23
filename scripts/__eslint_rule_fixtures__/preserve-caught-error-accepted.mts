export function parseConfig(text: string): unknown {
  try { return JSON.parse(text); } catch (error) {
    throw new Error("config is not JSON", { cause: error });
  }
}

export function parseOrRefuse(text: string): unknown {
  try { return JSON.parse(text); } catch {
    throw new Error("config is not JSON");
  }
}
