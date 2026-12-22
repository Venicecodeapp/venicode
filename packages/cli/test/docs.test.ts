import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { OPTIONS } from "../src/args.js";
import { COMMANDS } from "../src/commands.js";

/**
 * The documentation is part of the product: an option it leaves out does not
 * exist for the reader, and a link that goes nowhere is a dead end. These
 * tests hold site/docs to the code and to itself.
 */
const site = (path: string) => fileURLToPath(new URL(`../../../site/${path}`, import.meta.url));

interface Builder {
  PAGES: Array<[string, string]>;
  urlOf(file: string): string;
  buildAll(): Promise<Map<string, string>>;
}

let builder: Builder;
let pages: Map<string, string>;

beforeAll(async () => {
  builder = (await import(new URL("../../../site/docs-src/build.mjs", import.meta.url).href)) as Builder;
  pages = await builder.buildAll();
});

describe("site/docs", () => {
  it("is built from the current sources", async () => {
    for (const [file, html] of pages) {
      const written = (await readFile(site(`docs/${file}.html`), "utf8")).replace(/\r\n/g, "\n");
      expect(written === html.replace(/\r\n/g, "\n"), `docs/${file}.html is stale: run node site/docs-src/build.mjs`).toBe(true);
    }
  });

  it("names every command-line option", () => {
    const page = pages.get("terminal")!;
    // `resume`, `sessions` and `demo` are in the table of ways to start.
    for (const name of Object.keys(OPTIONS)) expect(page, `--${name}`).toContain(`--${name}`);
  });

  it("names every slash command", () => {
    const page = pages.get("terminal")!;
    const escaped = (text: string): string => text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    for (const [usage] of COMMANDS) expect(page, usage).toContain(`<code>${escaped(usage)}</code>`);
  });

  it("has no link that goes nowhere", async () => {
    const home = await readFile(site("index.html"), "utf8");
    const targets = new Map([...pages].map(([file, html]) => [builder.urlOf(file), html]));
    targets.set("/", home);

    const broken: string[] = [];
    for (const [from, html] of [...targets]) {
      for (const [, href] of html.matchAll(/<a\b[^>]*\shref="([^"]+)"/g)) {
        if (/^(https?:|mailto:)/.test(href!)) continue;
        const [path, hash] = href!.split("#") as [string, string | undefined];
        const target = path === "" ? html : targets.get(path);
        if (target === undefined || (hash && !target.includes(`id="${hash}"`))) broken.push(`${from} → ${href}`);
      }
    }
    for (const [from, html] of pages) {
      for (const [tag] of html.matchAll(/<a\b[^>]*>/g)) if (!/\shref="[^"]+"/.test(tag)) broken.push(`${from}: ${tag}`);
    }
    expect(broken).toEqual([]);
  });

  it("has nothing the site's CSP would block", () => {
    for (const [file, html] of pages) {
      expect(html, file).not.toMatch(/<style|\sstyle="|\son\w+="|<script(?![^>]*\ssrc=")/);
      expect(html, file).not.toMatch(/(?:src|<link[^>]*rel="stylesheet"[^>]*href)="https?:/);
    }
  });
});
