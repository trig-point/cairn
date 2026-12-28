import type { BrowserContext, Page } from "playwright";

// The page is served on loopback, so the web app asks for the passphrase; the proxy adds the fixture assertion only after that login socket opens.
export async function loopbackSignIn(context: BrowserContext, page: Page, fixture: Readonly<{ cookie: string; proxyUrl: string }>, passphrase: string): Promise<void> {
  const split = fixture.cookie.indexOf("=");
  await context.addCookies([{ name: fixture.cookie.slice(0, split), value: fixture.cookie.slice(split + 1), url: fixture.proxyUrl, httpOnly: true, sameSite: "Strict" }]);
  await page.goto(fixture.proxyUrl);
  const disclosure = page.locator('[data-walk="login-passphrase-disclosure"]'), field = page.locator('[data-walk="login-passphrase"]');
  const signInAgain = page.getByRole("button", { name: "Sign in again" });
  await signInAgain.or(disclosure).or(field).first().waitFor({ state: "visible" });
  if (await signInAgain.isVisible()) await signInAgain.click();
  await disclosure.or(field).first().waitFor({ state: "visible" });
  if (await disclosure.isVisible()) await disclosure.click();
  await field.fill(passphrase);
  await page.locator('[data-walk="login-submit"]').click();
  await field.waitFor({ state: "hidden" });
}
