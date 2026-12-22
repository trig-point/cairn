const baseConfig = module.require("./.dependency-cruiser.cjs");
const testFileExclusion = "\\.test\\.[cm]?[jt]sx?$";

module.exports = {
  ...baseConfig,
  forbidden: baseConfig.forbidden.filter(
    (rule) => ["no-cross-package-source-imports", "chat-view-imports", "chat-view-importers"].includes(rule.name),
  ),
  options: {
    ...baseConfig.options,
    exclude: {
      ...baseConfig.options.exclude,
      path: baseConfig.options.exclude.path.filter(
        (pathPattern) => pathPattern !== testFileExclusion,
      ),
    },
  },
};
