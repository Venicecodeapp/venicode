import { createReplayClient, type VeniceClient } from "@veniceapp/venice";
import { demoScript } from "@veniceapp/core";

export { createDemoProject, DEMO_TASK } from "@veniceapp/core";

export function createDemoClient(): VeniceClient {
  return createReplayClient(demoScript());
}
