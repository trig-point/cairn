/// <reference types="vite/client" />
import type { GroupedArchitectureModel } from "@cairn/contract/architecture";

// The web tsconfig cannot type a JSON import, so Vite inlines the file as text at build time.
const files = import.meta.glob<string>("./cairn-architecture.json", { eager: true, query: "?raw", import: "default" });

/** The checked-in model; the model check, not this parse, vouches for its shape. */
export const cairnArchitecture = JSON.parse(files["./cairn-architecture.json"] ?? "") as GroupedArchitectureModel;
