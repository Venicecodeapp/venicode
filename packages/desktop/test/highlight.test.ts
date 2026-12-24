import { describe, expect, it } from "vitest";
import { MOST_COLOURED, highlight, knowsLanguage } from "../src/renderer/highlight.js";

const kinds = (code: string, lang: string) => highlight(code, lang).filter((t) => t.kind !== null).map((t) => `${t.kind}:${t.text}`);
const whole = (code: string, lang: string) => highlight(code, lang).map((t) => t.text).join("");

describe("colour in code", () => {
  it("finds keywords, strings, numbers and comments in TypeScript", () => {
    expect(kinds('const a = "x // not a comment"; // real\nreturn 42;', "ts")).toEqual([
      "keyword:const", 'string:"x // not a comment"', "comment:// real", "keyword:return", "number:42",
    ]);
  });

  it("never loses or adds a character", () => {
    const samples: [string, string][] = [
      ["ts", "const s = `multi\nline ${x}`; /* open comment"],
      ["py", 'def f(x):\n    """doc\n    string"""\n    return x # done\ns = \'it'],
      ["sh", 'if [ "$#" -gt 0 ]; then echo "a b" # note\nfi'],
      ["sql", "SELECT name FROM users WHERE id = 'it''s' -- all"],
      ["json", '{"a": [1, 2.5e3, true, null]}'],
      ["rust", 'fn main() { let s = "multi\nline"; }'],
      ["go", "func main() { s := `raw\nstring` }"],
      ["yaml", "key: value # comment\nother: \"quoted\""],
      ["css", "a { color: red; /* note */ }"],
      ["text", "plain words"],
    ];
    for (const [lang, code] of samples) expect(whole(code, lang), lang).toBe(code);
  });

  it("knows a comment from a string in each family", () => {
    expect(kinds("x = 1  # set\nprint('# no')", "python")).toEqual(["number:1", "comment:# set", "string:'# no'"]);
    expect(kinds('echo "$#" # count', "bash")).toEqual(['string:"$#"', "comment:# count"]);
    expect(kinds("echo $# a#b", "sh")).toEqual([]);
    expect(kinds("select 1 -- one", "sql")).toEqual(["keyword:select", "number:1", "comment:-- one"]);
    expect(kinds("SELECT 'a--b'", "sql")).toEqual(["keyword:SELECT", "string:'a--b'"]);
  });

  it("takes a word for a keyword only when it is the whole word", () => {
    expect(kinds("format(information, classes, a1)", "js")).toEqual([]);
    expect(kinds("for (const of of list) {}", "js")).toEqual(["keyword:for", "keyword:const", "keyword:of", "keyword:of"]);
  });

  it("leaves an unknown language, no language and a very long block plain", () => {
    expect(highlight("const a = 1", "brainfuck")).toEqual([{ kind: null, text: "const a = 1" }]);
    expect(highlight("const a = 1", undefined)).toEqual([{ kind: null, text: "const a = 1" }]);
    expect(highlight("const a = 1;\n".repeat(MOST_COLOURED / 10), "ts")).toHaveLength(1);
    expect(highlight("", "ts")).toEqual([]);
    // A language is looked up by name, not found on the object's prototype.
    expect(knowsLanguage("constructor")).toBe(false);
    expect(knowsLanguage("TS")).toBe(true);
  });

  it("does not hang on what looks like the start of something", () => {
    const started = Date.now();
    highlight(`${'"'.repeat(5000)}${"/*".repeat(5000)}${"'\\".repeat(2000)}`, "ts");
    highlight(`${"#".repeat(5000)}${'"""'.repeat(2000)}`, "py");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
