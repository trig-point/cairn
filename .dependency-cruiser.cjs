const includeWebBoundaryFixtures =
  process.env.CAIRN_INCLUDE_WEB_BOUNDARY_FIXTURES === "1";
const webBoundaryFixtureExclusions = includeWebBoundaryFixtures
  ? []
  : [
      "(^|/)apps/web/src/__boundary_fixtures__/",
      "(^|/)scripts/__boundary_fixtures__/",
    ];
const path = module.require("node:path");
const { builtinModules } = module.require("node:module");
const webBoundaryInventory = module.require("./scripts/web-boundary-inventory.json");

function resolvedPackagePaths(packagePath, pnpmPackagePath = packagePath) {
  return [
    `^${packagePath}(/|$)`,
    `(^|/)node_modules/${packagePath}(/|$)`,
    `(^|/)node_modules/(?:\\.pnpm/)?${pnpmPackagePath}(@|/node_modules/|$)`,
  ];
}

function regexAlternatives(values) {
  return values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

const browserSourcePaths = `^(?:${regexAlternatives(webBoundaryInventory.browserSourceRoots)})/`;
const browserPackagePaths = `^(?:${regexAlternatives(webBoundaryInventory.browserSourceRoots.map((root) => root.replace(/\/src$/u, "")))})/`;

const browserNodeBuiltinPattern =
  `^(?:${regexAlternatives(webBoundaryInventory.nodeBuiltins)})(/|$)`;
// The ^node: catch-all is version-independent; only bare-name matches depend on the cruise runtime pinned to 22.23.4 in package.json engines, .nvmrc, and .github/workflows/ci.yml.
const contractRootNodeBuiltins = [
  ...new Set(
    builtinModules.map((builtinName) => builtinName.replace(/^node:/, "")),
  ),
].sort();
const contractRootNodeBuiltinPatterns =
  [
    "^node:.+(/|$)",
    `^(?:${regexAlternatives(contractRootNodeBuiltins)})(/|$)`,
  ];

const serverCapablePackagePaths = [
  ...resolvedPackagePaths("express"),
  ...resolvedPackagePaths("hono"),
  ...resolvedPackagePaths("next"),
  ...resolvedPackagePaths("ws"),
  ...resolvedPackagePaths("@tanstack/react-start", "@tanstack\\+react-start"),
];

const contractConfigPackagePaths = resolvedPackagePaths(
  "@cairn/contract/config",
  "@cairn\\+contract/config",
);
const contractConfigSourcePaths = ["^packages/contract/src/config\\.ts$"];
const trackedWorkSamplePaths = [
  ...resolvedPackagePaths("@cairn/contract/tracked-work-page/testing", "@cairn\\+contract/tracked-work-page/testing"),
  "^packages/contract/src/tracked-work-page(?:\\.testing\\.ts|-web-v1\\.fixture\\.json)$",
];

const serverAuthorityPackagePaths = webBoundaryInventory.serverAuthorityPackages.flatMap(
  (packagePath) => resolvedPackagePaths(packagePath, packagePath.replace("/", "\\+")),
);
const serverAuthoritySourcePaths = webBoundaryInventory.serverAuthoritySourcePaths.map(
  (sourcePath) => `^${regexAlternatives([sourcePath])}(/|$)`,
);
const sidecarPaths = [...resolvedPackagePaths("@cairn/sidecar", "@cairn\\+sidecar"), "^packages/sidecar(/|$)"];
const knowledgeModelPaths = [...resolvedPackagePaths("@cairn/knowledge-model", "@cairn\\+knowledge-model"), "^packages/knowledge-model(/|$)"];

const routeTreeAndRouterPaths = [
  "(^|/)routeTree\\.gen\\.[cm]?[jt]sx?$",
  ...resolvedPackagePaths("@tanstack/react-router", "@tanstack\\+react-router"),
];

const featureBoundaryRuleName = "no-cross-feature-source-imports";
const featureBoundaryTargetPath =
  "^apps/web/src/features/[^/]+/(?!index\\.[cm]?[jt]sx?$)";
const featureBoundaryRules = [
  {
    name: featureBoundaryRuleName,
    severity: "error",
    comment:
      "no-cross-feature-source-imports: feature slices must import sibling implementations through sibling index barrels.",
    from: {
      path: "^apps/web/src/features/([^/]+)/",
    },
    to: {
      path: featureBoundaryTargetPath,
      pathNot: "^apps/web/src/features/$1/",
    },
  },
];

const diagramFolder = "^apps/web/src/shared/diagram/";
const diagramLibraryPaths = [
  ...resolvedPackagePaths("@xyflow/react", "@xyflow\\+react"),
  ...resolvedPackagePaths("elkjs"),
];
const diagramRules = [
  {
    name: "diagram-stays-lazy",
    severity: "error",
    comment:
      "diagram-stays-lazy: React Flow, ELK and the diagram canvas load only through the Diagram export of shared/diagram/index.tsx, which imports them lazily.",
    from: { pathNot: `${diagramFolder}(?!.*\\.stories\\.tsx$)` },
    to: { path: [`${diagramFolder}(?!index\\.tsx$)`, ...diagramLibraryPaths] },
  },
  {
    name: "diagram-entry-stays-lazy",
    severity: "error",
    comment: "diagram-entry-stays-lazy: the diagram's eagerly loaded modules (its entry, types and status line) statically import only each other; the canvas comes through import().",
    from: { path: `${diagramFolder}(?:index\\.tsx|model\\.ts|status\\.tsx)$` },
    to: {
      path: [`${diagramFolder}(?!model\\.ts$|status\\.tsx$)`, ...diagramLibraryPaths],
      dependencyTypesNot: ["dynamic-import"],
    },
  },
  {
    name: "diagram-elk-in-worker",
    severity: "error",
    comment: "diagram-elk-in-worker: ELK runs only in its Web Worker, so only its client and worker script may be imported.",
    from: {},
    to: { path: resolvedPackagePaths("elkjs"), pathNot: "elkjs/lib/(?:elk-api\\.js|elk-worker\\.min\\.js)$" },
  },
];

module.exports = {
  // Baseline findings remain warnings; boundary fences are errors, asserted separately.
  forbidden: [
    {
      name: "no-web-server-packages",
      severity: "error",
      comment:
        "no-web-server-packages: apps/web is a static browser bundle and cannot import server-capable packages.",
      from: { path: browserPackagePaths },
      to: { path: serverCapablePackagePaths },
    },
    {
      name: "no-web-contract-config-imports",
      severity: "error",
      from: { path: browserPackagePaths },
      to: { path: [...contractConfigPackagePaths, ...contractConfigSourcePaths] },
    },
    {
      name: "no-tracked-work-samples-in-source",
      severity: "error",
      comment:
        "no-tracked-work-samples-in-source: tracked work sample data is for stories and tests only, so no other source may reach it, even through a story or test helper.",
      from: {
        pathNot: [
          "\\.stories\\.tsx$",
          "^(apps|packages)/[^/]+/test/",
          "^packages/contract/src/tracked-work-page\\.testing\\.ts$",
        ],
      },
      to: { path: trackedWorkSamplePaths, reachable: true },
    },
    {
      name: "no-web-sidecar-imports",
      severity: "error",
      comment:
        "no-web-sidecar-imports: apps/web communicates through @cairn/contract and cannot import the server authority.",
      from: { path: browserPackagePaths },
      to: { path: [...serverAuthorityPackagePaths, ...serverAuthoritySourcePaths] },
    },
    {
      name: "no-mcp-sidecar-imports",
      severity: "error",
      comment:
        "no-mcp-sidecar-imports: the MCP host reaches the sidecar only over its socket, through @cairn/contract frames, and cannot import the server authority.",
      from: { path: "^packages/mcp/" },
      to: { path: sidecarPaths },
    },
    {
      name: "no-mcp-knowledge-store-imports",
      severity: "error",
      from: { path: "^packages/mcp/", pathNot: "^packages/mcp/scripts/knowledge-record\\.smoke\\.mts$" },
      to: { path: knowledgeModelPaths },
    },
    {
      name: "no-cross-package-source-imports",
      severity: "error",
      comment:
        "no-cross-package-source-imports: workspace packages must be reached through their package names, not filesystem paths. The base options.exclude removes test files; depcruise:cross-package applies this rule without that test-file exclusion.",
      from: { path: "^(apps|packages)/([^/]+)/" },
      to: {
        path: "^(apps|packages)/",
        pathNot: "^$1/$2/",
        dependencyTypesNot: ["aliased"],
      },
    },
    {
      name: "chat-view-imports",
      severity: "error",
      comment:
        "chat-view-imports: the Chat View package imports nothing from apps/ and no workspace package except the @cairn/contract root, by path or by alias.",
      from: { path: "^packages/chat-view/" },
      to: {
        path: [
          "^apps/",
          "^packages/(?!chat-view/|contract/(?:src/index\\.ts|dist/index\\.(?:js|d\\.ts))$)",
          "^@cairn/(?!contract$|chat-view(?:/|$))",
        ],
      },
    },
    {
      name: "chat-view-importers",
      severity: "error",
      comment: "chat-view-importers: only the web app and the package itself import the Chat View package.",
      from: { pathNot: "^(?:apps/web|packages/chat-view)/" },
      to: { path: ["^packages/chat-view/", "^@cairn/chat-view(?:/|$)", "(^|/)node_modules/@cairn/chat-view/"] },
    },
    ...featureBoundaryRules,
    ...diagramRules,
    {
      name: "no-browser-node-builtins",
      severity: "error",
      comment:
        "no-browser-node-builtins: browser source cannot import Node server built-ins.",
      from: { path: browserSourcePaths },
      to: {
        path: browserNodeBuiltinPattern,
      },
    },
    {
      name: "no-contract-root-node-imports",
      severity: "error",
      comment:
        "no-contract-root-node-imports: the public contract root and fleet entry stay browser-safe; this source-graph fence excludes dist and node_modules.",
      from: { path: "^packages/contract/src/(?:index|fleet)\\.ts$" },
      to: {
        path: contractRootNodeBuiltinPatterns,
        reachable: true,
      },
    },
    {
      name: "no-terminal-state-libraries",
      severity: "error",
      comment:
        "no-terminal-state-libraries: terminal transport must send bytes directly to xterm.js.",
      from: { path: "(^|/)(?:terminal-transport|terminal)(?:/|$)" },
      to: {
        path: [
          ...resolvedPackagePaths("@tanstack/react-query", "@tanstack\\+react-query"),
          ...resolvedPackagePaths("zustand"),
        ],
      },
    },
    {
      name: "no-web-zod-imports",
      severity: "error",
      comment:
        "no-web-zod-imports: zod is importable only from @cairn/contract, and from @cairn/corpus-core because the MCP SDK takes zod schemas as tool inputSchema.",
      from: { pathNot: "(^|/)packages/(?:contract|corpus-core)(?:/|$)" },
      to: { path: resolvedPackagePaths("zod") },
    },
    {
      name: "no-shared-route-tree-imports",
      severity: "error",
      comment:
        "no-shared-route-tree-imports: generated route trees and TanStack Router stay inside the web app route layer.",
      from: { pathNot: "^apps/web/" },
      to: { path: routeTreeAndRouterPaths },
    },
    {
      name: "no-circular",
      severity: "warn",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-orphans",
      severity: "warn",
      from: {
        orphan: true,
        pathNot: [
          "\\.d\\.ts$",
          "\\.test\\.[cm]?[jt]sx?$",
          // A test support helper is imported only by test files, which options.exclude drops.
          "(^|/)(?:apps|packages)/[^/]+/test/support/",
          // Only test files import the shared hang ceiling, and options.exclude drops them.
          "^scripts/test-hang-ceiling\\.mts$",
          // index.html loads this script by its URL, so no import points to it.
          "^apps/web/public/theme-prepaint\\.js$",
          "(^|/)vite\\.config\\.[cm]?[jt]s$",
          "(^|/)(check-eslint-baseline|check-depcruise-baseline|run-script-tests)\\.mts$",
          "(^|/)scripts/__eslint_rule_fixtures__/",
          "^apps/desktop-windows/build-app\\.mts$",
        ],
      },
      to: {},
    },
    {
      name: "no-missing-deps",
      severity: "warn",
      // Lint rule fixtures are parsed only, never resolved or run; no-orphans exempts them too.
      from: { pathNot: "(^|/)scripts/__eslint_rule_fixtures__/" },
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: {
      path: [
        "(^|/)(?:apps|packages)/[^/]+/(?:dist|build|storybook-static)/",
        "^apps/desktop-windows/(?:target|app|gen)/",
        "\\.test\\.[cm]?[jt]sx?$",
        ...webBoundaryFixtureExclusions,
      ],
    },
    enhancedResolveOptions: {
      conditionNames: ["import", "require", "node", "default", "types"],
      exportsFields: ["exports"],
      extensions: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".json"],
    },
    // One alias list for every workspace package, so a cross-package import by name resolves as
    // aliased whichever package makes it (CAI-1903).
    tsConfig: {
      fileName: path.resolve(__dirname, "tsconfig.depcruise.json"),
    },
    tsPreCompilationDeps: true,
  },
};
