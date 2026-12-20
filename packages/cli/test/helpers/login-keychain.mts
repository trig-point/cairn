import type { ToolRequest, ToolResult } from "../../src/herdr-signing/mac-tools.ts";

export function fakeLoginKeychain(request: ToolRequest, stdout: string): ToolResult {
  return request.arguments.includes("-d")
    ? { code: 1, stdout: "", stderr: "" }
    : { code: 0, stdout, stderr: "" };
}
