import { describe, expect, it } from "vitest";
import { approvalNotice, finishedNotice } from "../src/main/notices.js";
import { menuTemplate } from "../src/main/menu.js";

describe("a notification for a waiting approval", () => {
  it("names the tool and what it is aimed at", () => {
    expect(approvalNotice("edit", "src/app.ts")).toEqual({ title: "venicode is waiting for your answer", body: "edit: src/app.ts" });
    expect(approvalNotice("bash", "npm test")).toMatchObject({ body: "bash: npm test" });
  });

  it("is one short line, whatever the command holds", () => {
    const { body } = approvalNotice("bash", `cat > secrets.env <<EOF\nTOKEN=abc123\nEOF\n${"x".repeat(400)}`);
    expect(body).toBe("bash: cat > secrets.env <<EOF");
    expect(approvalNotice("bash", "y".repeat(400)).body.length).toBeLessThanOrEqual(130);
    expect(approvalNotice("bash", "a\u0007b\tc").body).toBe("bash: a b c");
  });

  it("is only the tool when there is nothing it is aimed at", () => {
    expect(approvalNotice("todo", "").body).toBe("todo");
  });
});

describe("a notification for a task that ended", () => {
  it("says how it ended, and nothing of the answer", () => {
    expect(finishedNotice("stop")).toEqual({ title: "venicode has finished", body: "The task is done. The answer is in the window." });
    for (const reason of ["max-turns", "cut-off", "filtered", "budget", "error"]) {
      expect(finishedNotice(reason)).toMatchObject({ title: "venicode stopped" });
    }
  });

  it("is not sent for a task the user stopped", () => {
    expect(finishedNotice("aborted")).toBeNull();
  });
});

describe("the app's menu", () => {
  const roles = (opts: { mac: boolean; fromSource: boolean }) =>
    menuTemplate(opts).flatMap((menu) => [menu.role, ...(Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.role) : [])]);

  it("has no reload and no developer tools in the packaged app", () => {
    for (const mac of [true, false]) {
      const packaged = roles({ mac, fromSource: false });
      expect(packaged).not.toContain("reload");
      expect(packaged).not.toContain("forceReload");
      expect(packaged).not.toContain("toggleDevTools");
      // Electron's ready-made View menu brings all three with it.
      expect(packaged).not.toContain("viewMenu");
      expect(packaged).toContain("editMenu");
    }
  });

  it("keeps them when the app runs from source", () => {
    expect(roles({ mac: true, fromSource: true })).toEqual(expect.arrayContaining(["reload", "toggleDevTools"]));
  });

  it("has the app's own menu first on a Mac only", () => {
    expect(menuTemplate({ mac: true, fromSource: false })[0]).toEqual({ role: "appMenu" });
    expect(roles({ mac: false, fromSource: false })).not.toContain("appMenu");
  });
});
