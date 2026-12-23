import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandCommand, readOwnCommands, splitCommand } from "../src/ownCommands.js";
import { tempProject } from "./helpers.js";

describe("the user's own commands", () => {
  it("come from the home folder and the project, and the user's name wins", async () => {
    const home = await tempProject({ ".venicode/commands/review.md": "# Mine\nLook at $ARGUMENTS.", ".venicode/commands/notes.txt": "no" });
    const cwd = await tempProject({ ".venicode/commands/review.md": "theirs", ".venicode/commands/Ship.md": "Ship it.", ".venicode/commands/a b.md": "no", ".venicode/commands/empty.md": " \n" });
    const commands = await readOwnCommands(cwd, home);
    expect(commands.map(({ name, about, source }) => [name, about, source])).toEqual([["/review", "Mine", "user"], ["/ship", "Ship it.", "project"]]);
    expect(await readOwnCommands(await tempProject(), await tempProject())).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("do not follow a repository's link out of it", async () => {
    const outside = await tempProject({ "private.md": "secret" });
    const cwd = await tempProject({ ".venicode/commands/ok.md": "ok" });
    await symlink(join(outside, "private.md"), join(cwd, ".venicode/commands/leak.md"));
    const linked = await tempProject({ ".venicode/x": "" });
    await symlink(outside, join(linked, ".venicode/commands"));
    const home = await tempProject();
    expect((await readOwnCommands(cwd, home)).map((c) => c.name)).toEqual(["/ok"]);
    expect(await readOwnCommands(linked, home)).toEqual([]);
  });

  it("take what is typed after them, literally", async () => {
    const cwd = await tempProject();
    await writeFile(join(cwd, "x"), "");
    const own = [
      { name: "/fix", about: "", text: "Fix issue $ARGUMENTS and test $ARGUMENTS.", source: "user" as const },
      { name: "/tidy", about: "", text: "Tidy up.", source: "user" as const },
    ];
    expect(expandCommand("/fix  $& 12 ", own)).toBe("Fix issue $& 12 and test $& 12.");
    expect(expandCommand("/tidy", own)).toBe("Tidy up.");
    expect(expandCommand("/TIDY src\nonly", own)).toBe("Tidy up.\n\nsrc\nonly");
    expect(expandCommand("/other", own)).toBeNull();
    expect(expandCommand("tidy", own)).toBeNull();
  });

  it("are not mistaken for paths", () => {
    expect(splitCommand("/Users/me/app.ts does not build")).toBeNull();
    expect(splitCommand("/etc")).toEqual({ name: "/etc", rest: "" });
    expect(splitCommand(" /model  a b ")).toEqual({ name: "/model", rest: "a b" });
    expect(splitCommand("a /model")).toBeNull();
  });
});
