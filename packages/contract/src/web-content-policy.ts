import { GITHUB_WEB_ORIGIN } from "./config-values.ts";

// Settings posts a new app's form to GitHub.
export const WEB_CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; font-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self' " + GITHUB_WEB_ORIGIN;

// With no-referrer a POST names its origin as null, which the host refuses.
export const WEB_REFERRER_POLICY = "strict-origin";
