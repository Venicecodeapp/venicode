import { createReplayClient, type VeniceClient } from "@venicode/venice";
import { demoScript } from "@venicode/core";

export { createDemoProject, DEMO_TASK } from "@venicode/core";

export function createDemoClient(): VeniceClient {
  return createReplayClient(demoScript());
}
