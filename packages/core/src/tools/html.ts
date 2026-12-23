/** Elements whose contents are not something to read. */
const DROPPED = new Set(["script", "style", "svg", "noscript", "template", "iframe", "title", "nav"]);
const BLOCKS = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "aside", "table", "blockquote", "figure", "figcaption",
  "dl", "dt", "dd", "hr", "form", "details", "summary", "body",
]);
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™", mdash: "—", ndash: "–",
  hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", times: "×", rarr: "→", larr: "←", para: "¶",
};
/** An opening or closing tag, with ">" allowed inside quotes. Bounded, so a hostile page cannot make it crawl. */
const TAG = /<(\/?)([a-zA-Z][^\s/>]{0,40})((?:"[^"]{0,2000}"|'[^']{0,2000}'|[^'">]){0,1000})>/y;

/**
 * A web page as plain text with a little Markdown: headings, lists, code and
 * links are what a model needs from documentation. Not a full HTML parser: it
 * reads the page once from start to end, and what it does not know it leaves out.
 */
export function htmlToText(html: string, base: string): string {
  const main = /<main[\s>][\s\S]*<\/main\s*>/i.exec(html);
  const page = main ? main[0] : html;

  const out: string[] = [];
  let breaks = 0;
  let space = false;
  let pre = false;
  let lists = 0;
  let cells = 0;
  let link: { href: string; open: boolean } | null = null;

  const put = (text: string): void => {
    if (out.length > 0) {
      if (breaks > 0) out.push("\n".repeat(breaks));
      else if (space) out.push(" ");
    }
    breaks = 0;
    space = false;
    out.push(text);
  };
  const breakLine = (n: number): void => {
    breaks = Math.max(breaks, n);
  };
  const say = (raw: string): void => {
    const text = decode(raw);
    if (pre) {
      if (text) put(text);
      return;
    }
    const words = text.replace(/\s+/g, " ");
    if (words.startsWith(" ")) space = true;
    const core = words.trim();
    if (!core) return;
    if (link && !link.open) {
      put("[");
      link.open = true;
    }
    put(core);
    if (words.endsWith(" ")) space = true;
  };

  const unclosed = new Set<string>();
  let from = 0; // start of the text not yet said
  let i = 0;
  for (;;) {
    i = page.indexOf("<", i);
    if (i === -1) {
      say(page.slice(from));
      break;
    }
    if (page.startsWith("<!--", i)) {
      say(page.slice(from, i));
      const end = page.indexOf("-->", i + 4);
      if (end === -1) break;
      from = i = end + 3;
      continue;
    }
    if (!/[a-zA-Z/!?]/.test(page[i + 1] ?? "")) {
      i++; // a "<" that is only a "<"
      continue;
    }
    say(page.slice(from, i));
    TAG.lastIndex = i;
    const tag = TAG.exec(page);
    if (!tag) {
      // A doctype, or something broken: skip to where it seems to end.
      const end = page.indexOf(">", i);
      if (end === -1) break;
      from = i = end + 1;
      continue;
    }
    from = i = TAG.lastIndex;
    const closing = tag[1] === "/";
    const name = tag[2]!.toLowerCase();

    if (!closing && DROPPED.has(name) && !unclosed.has(name)) {
      const end = new RegExp(`</${name}[^>]{0,200}>`, "gi");
      end.lastIndex = i;
      if (end.exec(page)) from = i = end.lastIndex;
      else if (name === "script" || name === "style") break;
      else unclosed.add(name);
      continue;
    }

    if (name === "br") breakLine(1);
    else if (/^h[1-6]$/.test(name)) {
      breakLine(2);
      if (!closing) {
        put("#".repeat(Number(name[1])));
        space = true;
      }
    } else if (name === "ul" || name === "ol") {
      lists = Math.max(0, lists + (closing ? -1 : 1));
      breakLine(lists > (closing ? 0 : 1) ? 1 : 2);
    } else if (name === "li") {
      breakLine(1);
      if (!closing) {
        put(`${"  ".repeat(Math.max(0, lists - 1))}-`);
        space = true;
      }
    } else if (name === "tr") {
      breakLine(1);
      cells = 0;
    } else if ((name === "td" || name === "th") && !closing) {
      if (cells++ > 0) {
        put(" |");
        space = true;
      }
    } else if (name === "pre") {
      if (closing && pre) {
        if (!out.at(-1)?.endsWith("\n")) breakLine(1);
        put("```");
        breakLine(2);
      } else if (!closing && !pre) {
        breakLine(2);
        put("```");
        breakLine(1);
        if (page[i] === "\n") from = ++i;
      }
      pre = !closing;
    } else if (name === "code" && !pre) {
      // Without spaces of its own: they belong outside the marks.
      if (closing) out.push("`");
      else put("`");
    } else if (name === "a") {
      if (link?.open) out.push(`](${link.href})`);
      const href = closing ? null : address(tag[3]!, base);
      link = href ? { href, open: false } : null;
    } else if (BLOCKS.has(name)) breakLine(2);
  }
  return out.join("").trim();
}

function address(attributes: string, base: string): string | null {
  const match = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attributes);
  const href = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!href || href.startsWith("#")) return null;
  try {
    const url = new URL(decode(href), base);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/gi, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}
