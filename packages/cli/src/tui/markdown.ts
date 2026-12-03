/**
 * Just enough markdown for a terminal: fenced code blocks and inline code.
 *
 * Deliberately not a markdown parser. The text arrives token by token, so the
 * segmenter has to cope with a fence that is still open — the closing ``` may
 * be several seconds away — and a half-written one must not make the screen
 * flicker between styles.
 */
export type Segment =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string; lang?: string; open: boolean };

export function segment(markdown: string): Segment[] {
  const out: Segment[] = [];
  const lines = markdown.split("\n");

  let inCode = false;
  let lang: string | undefined;
  let buffer: string[] = [];

  const flush = (kind: "text" | "code", open = false): void => {
    if (buffer.length === 0) return;
    const text = buffer.join("\n");
    if (kind === "text" && !text.trim()) {
      buffer = [];
      return;
    }
    out.push(kind === "code" ? { kind, text, ...(lang ? { lang } : {}), open } : { kind, text });
    buffer = [];
  };

  for (const line of lines) {
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      if (inCode) {
        flush("code");
        inCode = false;
        lang = undefined;
      } else {
        flush("text");
        inCode = true;
        lang = fence[1]!.trim() || undefined;
      }
      continue;
    }
    buffer.push(line);
  }

  // An unterminated fence is the normal case mid-stream, not an error.
  flush(inCode ? "code" : "text", inCode);
  return out;
}

export interface InlinePart {
  text: string;
  code: boolean;
}

/** Splits a line on `backticks`, keeping the order. */
export function inline(text: string): InlinePart[] {
  const parts: InlinePart[] = [];
  const pattern = /`([^`\n]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index), code: false });
    parts.push({ text: match[1]!, code: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), code: false });
  return parts.length > 0 ? parts : [{ text, code: false }];
}
