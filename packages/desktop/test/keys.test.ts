import { describe, expect, it } from "vitest";
import { chooseKey, keyInEnvFile, storeProblem } from "../src/main/keys.js";

describe("whether a key can be stored on this system", () => {
  it("can where the system keeps secrets", () => {
    expect(storeProblem({ available: true, backend: null })).toBeNull();
    for (const backend of ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6", "unknown"]) expect(storeProblem({ available: true, backend }), backend).toBeNull();
  });

  it("cannot on Linux without a keyring, and says what to do in its place", () => {
    const problem = storeProblem({ available: true, backend: "basic_text" });
    expect(problem).toContain("VENICE_API_KEY");
    expect(problem).toContain("not stored");
  });

  it("cannot where nothing can be encrypted at all", () => {
    expect(storeProblem({ available: false, backend: null })).toContain("VENICE_API_KEY");
    expect(storeProblem({ available: false, backend: "gnome_libsecret" })).not.toBeNull();
  });
});

describe("which key a task is sent with", () => {
  it("is the stored one before the project's own .env.local", () => {
    expect(chooseKey({ stored: "mine", project: "theirs" })).toEqual({ key: "mine", source: "stored" });
  });

  it("is the environment's before either", () => {
    expect(chooseKey({ environment: "env", stored: "mine", project: "theirs" })).toEqual({ key: "env", source: "environment" });
  });

  it("is the project's only when there is no other", () => {
    expect(chooseKey({ environment: "", stored: null, project: "theirs" })).toEqual({ key: "theirs", source: "project" });
    expect(chooseKey({})).toEqual({ key: null, source: null });
  });

  it("reads the key from a .env.local as it is written there", () => {
    expect(keyInEnvFile('OTHER=1\n  VENICE_API_KEY = "abc" \n')).toBe("abc");
    expect(keyInEnvFile("VENICE_API_KEY=abc\r\nX=1")).toBe("abc");
    expect(keyInEnvFile("# VENICE_API_KEY=abc")).toBeNull();
    expect(keyInEnvFile("NOPE=1")).toBeNull();
  });
});
