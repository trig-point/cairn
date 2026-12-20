import assert from "node:assert/strict";
import test from "node:test";
import { MCP_MUX_ASSETS, MCP_MUX_RELEASE, MCP_MUX_VERSION } from "../src/mcp-mux-pin.ts";

void test("A1 release table exactly matches the independent upstream asset/digest oracle", () => {
  assert.equal(MCP_MUX_VERSION, "0.31.0");
  assert.equal(MCP_MUX_RELEASE, "https://github.com/thebtf/mcp-mux/releases/download/v0.31.0/");
  assert.deepEqual(MCP_MUX_ASSETS, {
    "darwin/x64": { asset: "mcp-mux-darwin-amd64", sha256: "a9803873dd0ee464db02f5c44d9874f17c363cb0478e2f0d10a2e3d800e92914" },
    "darwin/arm64": { asset: "mcp-mux-darwin-arm64", sha256: "1a08b1375d4f3eee3604402cdd44df2b2817b3844d39a68a4293b3847ab77aab" },
    "linux/x64": { asset: "mcp-mux-linux-amd64", sha256: "16affa096a728279c426717506fb7940286403f0b6dc54e805ee6453266d7dec" },
    "linux/arm64": { asset: "mcp-mux-linux-arm64", sha256: "83e03c27b6e549ce7ecd2ae9c24a234d27e4084c4dc2683df42dabeb0c3f26cd" },
    "win32/x64": { asset: "mcp-mux-windows-amd64.exe", sha256: "8fdded763dd3fdd60eba547d73ef6b787cbe2af161c3a37c064464fa31b4dd3a" },
  });
});
