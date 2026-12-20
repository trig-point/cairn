declare const page: { setViewportSize(size: unknown): void };
declare const cases: unknown[];
for (const entry of cases) page.setViewportSize(entry);
export {};
