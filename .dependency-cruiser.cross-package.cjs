const baseConfig = module.require("./.dependency-cruiser.cjs");
const testFileExclusion = "\\.test\\.[cm]?[jt]sx?$";

module.exports = {
  ...baseConfig,
  forbidden: baseConfig.forbidden.filter(
    (rule) => rule.name === "no-cross-package-source-imports",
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
