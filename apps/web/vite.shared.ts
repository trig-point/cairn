import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

import { productNamePlugin } from "./product-name.vite.ts";

// Keep only plugins shared between the app and Storybook to isolate app-only settings.
export default defineConfig({
  plugins: [tailwindcss(), productNamePlugin],
  // Matches the `@/*` path in tsconfig.json, which components.json points `shadcn add` at.
  resolve: {
    alias: [{ find: /^@\//u, replacement: fileURLToPath(new URL("./src/", import.meta.url)) }],
  },
});
