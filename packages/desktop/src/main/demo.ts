import { createReplayClient, type VeniceClient } from "@bauta/venice";
import { demoScript } from "@bauta/core";

export { createDemoProject, DEMO_TASK } from "@bauta/core";

export function createDemoClient(): VeniceClient {
  return createReplayClient(demoScript());
}
