// Builds the documentation: docs-src/pages/*.html → docs/*.html.
//
//   node site/docs-src/build.mjs          write the pages
//   node site/docs-src/build.mjs --check  fail if a written page is out of date
//
// The pages are plain HTML fragments. This adds what every page shares: the
// head, the menu, heading anchors, the table of contents and previous/next.
// No dependencies, and nothing inline: the site's CSP allows no inline script
// or style.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const SRC = join(here, "pages");
export const OUT = join(here, "../docs");
const REPO = "https://github.com/Venicecodeapp/venicode";

/** The menu, in reading order. [file, menu label] */
export const MENU = [
  ["Start", [["index", "Overview"], ["install", "Install"], ["models", "Choose a model"]]],
  ["Use it", [["terminal", "Terminal"], ["desktop", "Desktop app"], ["sessions", "Sessions"]]],
  ["Stay in control", [["privacy", "Privacy tiers"], ["permissions", "Permissions"], ["tools", "What the agent can do"]]],
  ["Set up a project", [["instructions", "Project instructions"], ["mcp", "MCP servers"]]],
  ["Reference", [["files", "Files and variables"], ["troubleshooting", "Troubleshooting"], ["limits", "Known limits"], ["code-signing", "Code signing policy"]]],
];
export const PAGES = MENU.flatMap(([, pages]) => pages);

export const urlOf = (file) => (file === "index" ? "/docs" : `/docs/${file}`);

const slug = (html) =>
  html.replace(/<[^>]+>/g, "").replace(/&[a-z]+;/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * Typographic apostrophes in prose, left alone in code and in tags. Short
 * inline code stays on one line; long pieces may wrap on a phone.
 */
function typeset(html) {
  return html
    .split(/(<pre[\s\S]*?<\/pre>|<code>[\s\S]*?<\/code>|<[^>]+>)/)
    .map((part, i) => {
      if (i % 2 === 0) return part.replace(/(\w)'(?=\w|\s)/g, "$1’");
      const code = part.match(/^<code>([\s\S]*)<\/code>$/);
      return code && code[1].replace(/&[a-z]+;/g, "x").length > 34 ? `<code class="long">${code[1]}</code>` : part;
    })
    .join("");
}

/** `<!-- title: … -->` and `<!-- description: … -->` at the top of a fragment. */
function meta(source, key, file) {
  const m = source.match(new RegExp(`<!--\\s*${key}:\\s*([\\s\\S]*?)\\s*-->`));
  if (!m) throw new Error(`${file}: no ${key}`);
  return m[1];
}

export function render(file, source) {
  const title = meta(source, "title", file);
  const description = meta(source, "description", file);
  const toc = [];

  const body = typeset(source.replace(/<!--[\s\S]*?-->\s*/g, ""))
    .replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_, level, text) => {
      const id = slug(text);
      if (level === "2") toc.push([id, text.replace(/<[^>]+>/g, "")]);
      return `<h${level} id="${id}">${text} <a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${level}>`;
    })
    // <pre title="PowerShell"> gets a visible label. docs.js adds a copy button
    // to every block except <pre data-output>, which shows what appears on screen.
    .replace(/<pre( data-output)?(?: title="([^"]*)")?>([\s\S]*?)<\/pre>/g, (_, output, label, code) =>
      `<div class="code${output ? " output" : ""}">${label ? `<p class="code-label">${label}</p>` : ""}<pre tabindex="0"><code>${code.replace(/^\n|\n$/g, "")}</code></pre></div>`)
    .replace(/<table>/g, '<div class="table" tabindex="0"><table>')
    .replace(/<\/table>/g, "</table></div>")
    .trim();

  const at = PAGES.findIndex(([f]) => f === file);
  const prev = PAGES[at - 1];
  const next = PAGES[at + 1];
  const canonical = `https://venicode.com${urlOf(file)}`;
  const pageTitle = file === "index" ? "venicode documentation" : `${title} — venicode documentation`;

  const menu = MENU.map(([group, pages]) => [
    `      <p>${group}</p>`,
    "      <ul>",
    ...pages.map(([f, label]) =>
      `        <li><a href="${urlOf(f)}"${f === file ? ' aria-current="page"' : ""}>${label}</a></li>`),
    "      </ul>",
  ].join("\n")).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle}</title>
<meta name="description" content="${description}">
<meta property="og:title" content="${pageTitle}">
<meta property="og:description" content="${description}">
<meta property="og:type" content="article">
<meta property="og:url" content="${canonical}">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#14110F">
<meta name="referrer" content="no-referrer">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="/assets/mark.svg" type="image/svg+xml">
<link rel="stylesheet" href="/css/site.css">
<link rel="stylesheet" href="/css/docs.css">
<script type="module" src="/js/docs.js"></script>
</head>
<body class="docs">
<!-- Generated by site/docs-src/build.mjs. Edit site/docs-src/pages/${file}.html instead. -->
<a class="skip" href="#content">Skip to content</a>

<header class="docs-top">
  <a class="wordmark" href="/">venicode</a>
  <a class="docs-home" href="/docs">Docs</a>
  <nav aria-label="Site">
    <a href="/#download">Download</a>
    <a href="${REPO}" rel="noopener noreferrer">GitHub</a>
  </nav>
  <button class="menu-button" type="button" aria-expanded="false" aria-controls="docs-menu">Menu</button>
</header>

<div class="docs-shell">
  <nav class="docs-menu" id="docs-menu" aria-label="Documentation">
${menu}
  </nav>

  <main class="docs-main" id="content">
<h1>${title}</h1>
${body}

    <nav class="turn" aria-label="Previous and next page">
      ${prev ? `<a class="prev" href="${urlOf(prev[0])}"><span>Previous</span>${prev[1]}</a>` : "<span></span>"}
      ${next ? `<a class="next" href="${urlOf(next[0])}"><span>Next</span>${next[1]}</a>` : "<span></span>"}
    </nav>
    <footer class="docs-foot">
      <p>Something wrong or missing here? <a href="${REPO}/blob/main/site/docs-src/pages/${file}.html" rel="noopener noreferrer">Fix this page on GitHub</a>.</p>
      <p>A project of the <a href="https://vvveity.com" rel="noopener noreferrer">vvveity</a> lab (<a href="https://x.com/vvveity" rel="noopener noreferrer">@vvveity</a>).</p>
      <p>venicode is an independent open-source project. Not made by, endorsed by or affiliated with Venice.ai.</p>
    </footer>
  </main>

  ${toc.length > 1 ? `<nav class="docs-toc" aria-label="On this page">
    <p>On this page</p>
    <ul>
${toc.map(([id, text]) => `      <li><a href="#${id}">${text}</a></li>`).join("\n")}
    </ul>
  </nav>` : ""}
</div>
</body>
</html>
`;
}

export async function buildAll() {
  const out = new Map();
  for (const [file] of PAGES) out.set(file, render(file, (await readFile(join(SRC, `${file}.html`), "utf8")).replace(/\r\n/g, "\n")));
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const check = process.argv.includes("--check");
  const stale = [];
  await mkdir(OUT, { recursive: true });
  for (const [file, html] of await buildAll()) {
    const path = join(OUT, `${file}.html`);
    if (check) {
      if ((await readFile(path, "utf8").catch(() => "")) !== html) stale.push(file);
    } else {
      await writeFile(path, html, "utf8");
    }
  }
  if (stale.length > 0) {
    console.error(`Out of date: ${stale.join(", ")}. Run: node site/docs-src/build.mjs`);
    process.exit(1);
  }
  console.log(check ? "docs are up to date" : `${PAGES.length} pages written to site/docs`);
}
