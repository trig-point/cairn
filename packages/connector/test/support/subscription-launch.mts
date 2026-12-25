import { SUPPORTED_AGENT_KINDS } from "@cairn/contract";
import { launchArgsWith as launchArgsBilling } from "../../src/model-gateway/index.ts";
import { GatewayLaunchRoute } from "../../src/model-gateway/launch-route.ts";

/** A launch on the subscriptions, for the tests that are not about which account pays. */
export const launchArgsWith = (...rest: Parameters<typeof launchArgsBilling> extends [unknown, ...infer Rest] ? Rest : never) =>
  launchArgsBilling(null, ...rest);

type Billing = Parameters<GatewayLaunchRoute["launchArgs"]>;
type Unbilled = Billing extends [unknown, ...infer Rest] ? Rest : never;

/** The same route, whose launches may leave the account out. */
export class SubscriptionRoute extends GatewayLaunchRoute {
  public override launchArgs(...args: Billing | Unbilled): ReturnType<GatewayLaunchRoute["launchArgs"]> {
    const unbilled = SUPPORTED_AGENT_KINDS.some((kind) => kind === args[0]);
    return super.launchArgs(...(unbilled ? [null, ...args] : args) as Billing);
  }
}
