/**
 * Every test file gets a home folder of its own. The app keeps a few things
 * in the user's home (a key for sealing sessions, approvals, settings), and
 * a test run must neither read the developer's nor leave its own behind.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ink draws nothing until it exits when it believes it runs in CI, and the
// tests read what it draws.
for (const name of Object.keys(process.env)) {
  if (name === "CI" || name === "CONTINUOUS_INTEGRATION" || name.startsWith("CI_")) delete process.env[name];
}

const home = mkdtempSync(join(tmpdir(), "venicode-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
