import * as agentFeature from "../src/features/agent/index.ts";
import * as answerFeature from "../src/features/answer/index.ts";
import * as fleetFeature from "../src/features/fleet/index.ts";
import * as killFeature from "../src/features/kill/index.ts";
import * as leaseFeature from "../src/features/lease/index.ts";
import * as sendFeature from "../src/features/send/index.ts";
import * as spawnFeature from "../src/features/spawn/index.ts";
import * as terminalFeature from "../src/features/terminal/index.ts";
import * as transportFeature from "../src/features/transport/index.ts";
import * as appEntry from "../src/app/index.ts";
import * as sharedEntry from "../src/shared/index.ts";

export const moduleResolutionFeatureBarrels = [
  agentFeature,
  answerFeature,
  fleetFeature,
  killFeature,
  leaseFeature,
  sendFeature,
  spawnFeature,
  terminalFeature,
  transportFeature,
  appEntry,
  sharedEntry,
];
