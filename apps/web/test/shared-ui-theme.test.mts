import assert from "node:assert/strict";
import test from "node:test";

import { browser, launchBrowser } from "./support/launched-browser.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

launchBrowser();

async function readThemeTokenValues(colorScheme: "light" | "dark") {
  const origin = sharedWebTestServerUrl();
  const context = await browser.newContext({ colorScheme });
  const page = await context.newPage();
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
    return await page.evaluate(async ({ baseUrl, theme }) => {
      document.documentElement.dataset.theme = theme;
      await import(`${baseUrl}/src/styles.css`);
      const { UpdateDiff } = await import(`${baseUrl}/src/shared/ui/update-diff.tsx`) as typeof import("../src/shared/ui/update-diff.tsx");
      const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
      const findDep = (name: string) => resources.find((url) => url.includes(`/.vite/deps/${name}`)) ?? `${baseUrl}/node_modules/.vite/deps/${name}`;
      const [{ default: React }, { default: ReactDOM }] = await Promise.all([
        import(findDep("react.js")) as Promise<{ default: typeof import("react") }>,
        import(findDep("react-dom_client.js")) as Promise<{ default: typeof import("react-dom/client") }>,
      ]);
      const probe = document.body.appendChild(document.createElement("div"));
      const backdrop = probe.appendChild(document.createElement("div"));
      backdrop.className = "bg-backdrop";
      const backdropStrong = probe.appendChild(document.createElement("div"));
      backdropStrong.className = "bg-backdrop-strong";
      const diffMount = probe.appendChild(document.createElement("div"));
      const root = ReactDOM.createRoot(diffMount);
      root.render(React.createElement(UpdateDiff, { rows: [{ type: "add", text: "added" }, { type: "del", text: "removed" }] }));
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      const addRow = diffMount.querySelector('[data-row="add"]');
      const delRow = diffMount.querySelector('[data-row="del"]');
      const addMarker = addRow?.querySelector("span") ?? null;
      const delMarker = delRow?.querySelector("span") ?? null;
      const rootStyle = getComputedStyle(document.documentElement);
      return {
        backdrop: getComputedStyle(backdrop).backgroundColor,
        backdropStrong: getComputedStyle(backdropStrong).backgroundColor,
        destructiveFg: rootStyle.getPropertyValue("--color-destructive-fg").trim(),
        surfaceRaised: rootStyle.getPropertyValue("--color-surface-raised").trim(),
        addBg: addRow === null ? "" : getComputedStyle(addRow).backgroundColor,
        delBg: delRow === null ? "" : getComputedStyle(delRow).backgroundColor,
        addFg: addMarker === null ? "" : getComputedStyle(addMarker).color,
        delFg: delMarker === null ? "" : getComputedStyle(delMarker).color,
      };
    }, { baseUrl: origin, theme: colorScheme });
  } finally {
    await context.close();
  }
}

void test("Toaster follows the resolved theme when it differs from the system scheme", async () => {
  const origin = sharedWebTestServerUrl();
  const context = await browser.newContext({ colorScheme: "dark" });
  const page = await context.newPage();
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
    await page.evaluate(async (baseUrl) => {
      document.documentElement.dataset.theme = "light";
      await import(`${baseUrl}/src/styles.css`);
      const { Toaster } = await import(`${baseUrl}/src/shared/ui/sonner.tsx`) as typeof import("../src/shared/ui/sonner.tsx");
      // Import Vite's exact prebundled module URLs (including ?v=) so toast() hits Toaster's ToastState.
      const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
      const findDep = (name: string) => resources.find((url) => url.includes(`/.vite/deps/${name}`)) ?? `${baseUrl}/node_modules/.vite/deps/${name}`;
      const [{ default: React }, { default: ReactDOM }, { toast }] = await Promise.all([
        import(findDep("react.js")) as Promise<{ default: typeof import("react") }>,
        import(findDep("react-dom_client.js")) as Promise<{ default: typeof import("react-dom/client") }>,
        import(findDep("sonner.js")) as Promise<{ toast: typeof import("sonner").toast }>,
      ]);
      function Probe() {
        React.useEffect(() => {
          toast("Theme sync check", { duration: 60_000 });
        }, []);
        return React.createElement(Toaster);
      }
      const mount = document.body.appendChild(document.createElement("div"));
      ReactDOM.createRoot(mount).render(React.createElement(Probe));
    }, origin);

    const toaster = page.locator("[data-sonner-toaster]");
    await toaster.waitFor({ state: "attached", timeout: 5_000 });
    assert.equal(await toaster.getAttribute("data-sonner-theme"), "light");

    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await page.waitForFunction(
      () => document.querySelector("[data-sonner-toaster]")?.getAttribute("data-sonner-theme") === "dark",
      undefined,
      { timeout: 5_000 },
    );
    assert.equal(await toaster.getAttribute("data-sonner-theme"), "dark");

    await page.evaluate(() => {
      delete document.documentElement.dataset.theme;
    });
    await page.waitForFunction(
      () => document.querySelector("[data-sonner-toaster]")?.getAttribute("data-sonner-theme") === "light",
      undefined,
      { timeout: 5_000 },
    );
    assert.equal(await toaster.getAttribute("data-sonner-theme"), "light");

    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(
      () => document.querySelector("[data-sonner-toaster]")?.getAttribute("data-sonner-theme") === "dark",
      undefined,
      { timeout: 5_000 },
    );
    assert.equal(await toaster.getAttribute("data-sonner-theme"), "dark");
  } finally {
    await context.close();
  }
});

void test("shared backdrop and diff tokens render with exact light and dark colors", async () => {
  const light = await readThemeTokenValues("light");
  assert.deepEqual(light, {
    backdrop: "rgba(0, 0, 0, 0.5)",
    backdropStrong: "rgba(0, 0, 0, 0.6)",
    destructiveFg: "#ffffff",
    surfaceRaised: "#ffffff",
    addBg: "oklab(0.475279 -0.0816711 0.0385968 / 0.16)",
    delBg: "oklab(0.492917 0.133694 0.0830411 / 0.16)",
    addFg: "rgb(43, 107, 69)",
    delFg: "rgb(168, 50, 31)",
  });

  const dark = await readThemeTokenValues("dark");
  assert.deepEqual(dark, {
    backdrop: "rgba(0, 0, 0, 0.5)",
    backdropStrong: "rgba(0, 0, 0, 0.6)",
    destructiveFg: "#ffffff",
    surfaceRaised: "#1b1b1e",
    addBg: "oklab(0.7264 -0.109832 0.0468487 / 0.16)",
    delBg: "oklab(0.682902 0.131038 0.0790442 / 0.16)",
    addFg: "rgb(95, 189, 136)",
    delFg: "rgb(232, 112, 92)",
  });
});
