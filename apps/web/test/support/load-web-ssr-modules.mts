import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Plugin, type ViteDevServer } from "vite";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export async function createWebSsrViteServer(): Promise<ViteDevServer> {
  const cacheDir = await mkdtemp(resolve(tmpdir(), "cairn-web-ssr-vite-"));
  const cleanupCachePlugin: Plugin = {
    name: "cairn-web-ssr-vite-cache-cleanup",
    closeBundle: async () => rm(cacheDir, { recursive: true, force: true }),
  };

  try {
    return await createServer({
      root: webRoot,
      cacheDir,
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: [cleanupCachePlugin],
      server: { middlewareMode: true, hmr: false, ws: false },
    });
  } catch (error: unknown) {
    await rm(cacheDir, { recursive: true, force: true });
    throw error;
  }
}

export async function loadWebSsrModules(moduleIds: readonly string[]): Promise<unknown[]> {
  if (moduleIds.length === 0) {
    throw new Error("At least one web SSR module is required");
  }

  const viteServer = await createWebSsrViteServer();

  try {
    const loadedModules: unknown[] = [];
    for (const moduleId of moduleIds) {
      loadedModules.push(await viteServer.ssrLoadModule(moduleId));
    }
    return loadedModules;
  } finally {
    await viteServer.close();
  }
}
