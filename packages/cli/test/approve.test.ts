import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@venicode/core";
import { PassThrough, Writable } from "node:stream";
import { makeApprover, parseAnswer } from "../src/approve.js";

const request: ApprovalRequest = {
  tool: "edit",
  target: "src/a.ts",
  input: {},
  preview: {
    title: "edit src/a.ts",
    body: "",
    diff: [
      { kind: "del", text: "const a = 1;" },
      { kind: "add", text: "const a = 2;" },
    ],
    stats: { added: 1, removed: 1 },
  },
};

function withoutTerminal(): string[] {
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  return written;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("approver with nobody at the keyboard", () => {
  it("refuses instead of waiting on a prompt that cannot be answered", async () => {
    const written = withoutTerminal();
    const approve = makeApprover({ autoYes: false });

    // The real failure this guards against is a hang, so the timeout is the
    // assertion as much as the value is.
    const answer = await Promise.race([
      approve(request),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 500)),
    ]);

    expect(answer).toBe(false);
    expect(written.join("")).toContain("no terminal");
  });

  it("still shows the diff before refusing", async () => {
    const written = withoutTerminal();
    await makeApprover({ autoYes: false })(request);

    const output = written.join("");
    expect(output).toContain("unmask");
    expect(output).toContain("const a = 2;");
  });

  it("points at the flag that approves without a terminal", async () => {
    const written = withoutTerminal();
    await makeApprover({ autoYes: false })(request);
    expect(written.join("")).toContain("--yes");
  });

  it("approves when the caller has said to assume yes", async () => {
    const written = withoutTerminal();
    await expect(makeApprover({ autoYes: false, assume: "yes" })(request)).resolves.toBe(true);
    expect(written.join("")).toContain("y (no terminal)");
  });

  it("approves everything under --yes without printing a prompt", async () => {
    const written = withoutTerminal();
    await expect(makeApprover({ autoYes: true })(request)).resolves.toBe(true);
    expect(written.join("")).toBe("");
  });
});

describe("what a typed answer says", () => {
  it("knows yes, no and always, however they are cased", () => {
    expect(parseAnswer("y")).toBe("yes");
    expect(parseAnswer(" YES ")).toBe("yes");
    expect(parseAnswer("a")).toBe("always");
    expect(parseAnswer("Always")).toBe("always");
    expect(parseAnswer("n")).toBe("no");
    expect(parseAnswer("no")).toBe("no");
  });

  it("takes always! for the lasting answer, and only with its mark", () => {
    expect(parseAnswer("always!")).toBe("forever");
    expect(parseAnswer(" Always! ")).toBe("forever");
    expect(parseAnswer("a!")).toBeNull();
    expect(parseAnswer("A")).toBe("always");
  });

  it("takes an empty line, or anything else, for no answer at all", () => {
    for (const typed of ["", "   ", "\t", "ok", "yy", "sure", "1"]) expect(parseAnswer(typed)).toBeNull();
  });
});

describe("approver at a terminal", () => {
  /** A keyboard and a screen. What is "typed" before a question is on screen is typed ahead. */
  function terminal() {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input }) as unknown as NodeJS.ReadStream;
    let shown = "";
    const output = new Writable({
      write(chunk, _encoding, done) {
        shown += String(chunk);
        done();
      },
    });
    const questions = () => shown.split("there is no default").length - 1;
    /** Wait until the question has been put this many times, then type. */
    const answer = async (nth: number, text: string) => {
      while (questions() < nth) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 20));
      (input as unknown as PassThrough).write(text);
    };
    return { input, output, answer, questions, shown: () => shown };
  }

  it("does not approve on Enter that was pressed before the question appeared", async () => {
    const { input, output, answer, questions } = terminal();
    const approve = makeApprover({ autoYes: false, input, output });
    (input as unknown as PassThrough).write("\n\n");
    const decided = approve(request);
    await answer(1, "n\n");
    await expect(decided).resolves.toBe(false);
    expect(questions()).toBe(1);
  });

  it("does not take a typed-ahead y for an answer either", async () => {
    const { input, output, answer } = terminal();
    const approve = makeApprover({ autoYes: false, input, output });
    (input as unknown as PassThrough).write("y\n");
    const decided = approve(request);
    await answer(1, "n\n");
    await expect(decided).resolves.toBe(false);
  });

  it("asks again on an empty line, and refuses after the third", async () => {
    const { input, output, answer, questions, shown } = terminal();
    const decided = makeApprover({ autoYes: false, input, output })(request);
    await answer(1, "\n");
    await answer(2, "\n");
    await answer(3, "\n");
    await expect(decided).resolves.toBe(false);
    expect(questions()).toBe(3);
    expect(shown()).toContain("Refused: there was no answer.");
  });

  it("approves on y typed at the question, also after an empty line", async () => {
    const { input, output, answer } = terminal();
    const decided = makeApprover({ autoYes: false, input, output })(request);
    await answer(1, "\n");
    await answer(2, "yes\n");
    await expect(decided).resolves.toBe(true);
  });

  it("remembers always for the same call, and only for that one", async () => {
    const { input, output, answer, questions } = terminal();
    const approve = makeApprover({ autoYes: false, input, output });
    const first = approve(request);
    await answer(1, "a\n");
    await expect(first).resolves.toBe(true);
    await expect(approve(request)).resolves.toBe(true);
    expect(questions()).toBe(1);

    const other = approve({ ...request, target: "src/b.ts" });
    await answer(2, "n\n");
    await expect(other).resolves.toBe(false);
  });

  it("saves always! as a rule, says what was saved, and does not ask again", async () => {
    const { input, output, answer, questions, shown } = terminal();
    const saved: string[] = [];
    const approve = makeApprover({
      autoYes: false,
      input,
      output,
      allowAlways: async (tool, target) => {
        saved.push(`${tool} ${target}`);
        return null;
      },
    });
    const first = approve(request);
    await answer(1, "always!\n");
    await expect(first).resolves.toBe(true);
    expect(saved).toEqual(["edit src/a.ts"]);
    expect(shown()).toContain("Saved in ~/.venicode/charter.json: edit src/a.ts is allowed from now on, in this project.");
    await expect(approve(request)).resolves.toBe(true);
    expect(questions()).toBe(1);
  });

  it("says why when always! holds for the session only", async () => {
    const { input, output, answer, shown } = terminal();
    const approve = makeApprover({ autoYes: false, input, output, allowAlways: async () => "A saved rule covers one plain command, and this is more than one." });
    const decided = approve(request);
    await answer(1, "always!\n");
    await expect(decided).resolves.toBe(true);
    expect(shown()).toContain("Allowed for this session only, and not saved: edit src/a.ts. A saved rule covers one plain command");
    expect(shown()).not.toContain("Saved in");
  });

  it("does not call a rule saved when saving it failed, or when nothing can save it", async () => {
    const { input, output, answer, shown } = terminal();
    const failing = makeApprover({ autoYes: false, input, output, allowAlways: async () => Promise.reject(new Error("disk full")) });
    const decided = failing(request);
    await answer(1, "always!\n");
    await expect(decided).resolves.toBe(true);
    expect(shown()).toContain("not saved: edit src/a.ts. disk full");

    const none = terminal();
    const second = makeApprover({ autoYes: false, input: none.input, output: none.output })(request);
    await none.answer(1, "always!\n");
    await expect(second).resolves.toBe(true);
    expect(none.shown()).toContain("for this session only, and not saved");
  });

  it("names the lasting answer in the question", async () => {
    const { input, output, answer, shown } = terminal();
    const decided = makeApprover({ autoYes: false, input, output })(request);
    await answer(1, "n\n");
    await decided;
    expect(shown()).toContain("[a]lways this session / always! from now on, in this project");
  });

  it("refuses when the input ends without an answer", async () => {
    const { input, output, answer } = terminal();
    const decided = makeApprover({ autoYes: false, input, output })(request);
    await answer(1, "");
    (input as unknown as PassThrough).end();
    await expect(decided).resolves.toBe(false);
  });

  it("prints a preview clean even if it did not come clean", async () => {
    const { input, output, answer, shown } = terminal();
    const dirty = { ...request, preview: { ...request.preview, title: "edit \u001b[2Ja.ts", diff: [{ kind: "add" as const, text: "x\u001b]0;t\u0007" }] } };
    const decided = makeApprover({ autoYes: false, input, output })(dirty);
    await answer(1, "n\n");
    await decided;
    expect(shown()).not.toContain("\u001b[2J");
    expect(shown()).not.toContain("\u0007");
  });
});
