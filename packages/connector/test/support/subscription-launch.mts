import { launchArgsWith as launchArgsBilling } from "../../src/model-gateway/index.ts";

/** A launch on the subscriptions, for the tests that are not about which account pays. */
export const launchArgsWith = (...rest: Parameters<typeof launchArgsBilling> extends [unknown, ...infer Rest] ? Rest : never) =>
  launchArgsBilling(null, ...rest);
