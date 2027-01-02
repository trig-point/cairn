import assert from "node:assert/strict";
import test from "node:test";

import { browser, launchBrowser } from "./support/launched-browser.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

launchBrowser();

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

void test("shared scrim and diff tokens render with exact non-transparent values", async () => {
  const origin = sharedWebTestServerUrl();
  const context = await browser.newContext({ colorScheme: "light" });
  const page = await context.newPage();
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
    const computed = await page.evaluate(async (baseUrl) => {
      await import(`${baseUrl}/src/styles.css`);
      const { UpdateDiff } = await import(`${baseUrl}/src/shared/ui/update-diff.tsx`) as typeof import("../src/shared/ui/update-diff.tsx");
      const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
      const findDep = (name: string) => resources.find((url) => url.includes(`/.vite/deps/${name}`)) ?? `${baseUrl}/node_modules/.vite/deps/${name}`;
      const [{ default: React }, { default: ReactDOM }] = await Promise.all([
        import(findDep("react.js")) as Promise<{ default: typeof import("react") }>,
        import(findDep("react-dom_client.js")) as Promise<{ default: typeof import("react-dom/client") }>,
      ]);
      const probe = document.body.appendChild(document.createElement("div"));
      const scrim = probe.appendChild(document.createElement("div"));
      scrim.className = "bg-scrim";
      const scrimStrong = probe.appendChild(document.createElement("div"));
      scrimStrong.className = "bg-scrim-strong";
      const diffMount = probe.appendChild(document.createElement("div"));
      const root = ReactDOM.createRoot(diffMount);
      root.render(React.createElement(UpdateDiff, { rows: [{ type: "add", text: "added" }, { type: "del", text: "removed" }] }));
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      const addRow = diffMount.querySelector('[data-row="add"]');
      const delRow = diffMount.querySelector('[data-row="del"]');
      const rootStyle = getComputedStyle(document.documentElement);
      return {
        scrim: getComputedStyle(scrim).backgroundColor,
        scrimStrong: getComputedStyle(scrimStrong).backgroundColor,
        destructiveFg: rootStyle.getPropertyValue("--color-destructive-fg").trim(),
        surfaceRaised: rootStyle.getPropertyValue("--color-surface-raised").trim(),
        addBg: addRow === null ? "" : getComputedStyle(addRow).backgroundColor,
        delBg: delRow === null ? "" : getComputedStyle(delRow).backgroundColor,
      };
    }, origin);

    assert.equal(computed.scrim, "rgba(0, 0, 0, 0.5)");
    assert.equal(computed.scrimStrong, "rgba(0, 0, 0, 0.6)");
    assert.equal(computed.destructiveFg, "#ffffff");
    assert.ok(computed.surfaceRaised !== "");
    assert.ok(computed.addBg !== "" && computed.addBg !== "rgba(0, 0, 0, 0)");
    assert.ok(computed.delBg !== "" && computed.delBg !== "rgba(0, 0, 0, 0)");
  } finally {
    await context.close();
  }
});
