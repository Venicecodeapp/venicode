/**
 * Colour for code in an answer: keywords, strings, comments and numbers.
 *
 * Not a parser, and it does not try to be one. Each family of languages has
 * one pattern that finds comments, strings, numbers and words, in that order
 * at each place, so a `//` inside a string is a string and a quote inside a
 * comment is a comment. A word is a keyword when the language's list has it.
 * What it gives back is plain data; the caller builds the nodes, and the
 * text of every piece goes in as text.
 */
export type TokenKind = "keyword" | "string" | "comment" | "number";

export interface Token {
  /** null for text that is left as it is. */
  kind: TokenKind | null;
  text: string;
}

/** Past this a block is shown plain: colouring it would cost more than it tells. */
export const MOST_COLOURED = 20_000;

interface Family {
  pattern: RegExp;
  keywords: ReadonlySet<string>;
  /** Keywords are found whatever their case, as in SQL. */
  anyCase?: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const NUMBER = String.raw`(?<number>\b(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\w*)`;
const WORD = String.raw`(?<word>[A-Za-z_$][\w$]*)`;
/** A string on one line; left open, it ends with the line. */
const QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?`;

function family(comment: string, string: string, keywords: string, anyCase = false): Family {
  const parts = [comment && `(?<comment>${comment})`, string && `(?<string>${string})`, NUMBER, WORD].filter(Boolean);
  return { pattern: new RegExp(parts.join("|"), "g"), keywords: words(keywords), ...(anyCase ? { anyCase } : {}) };
}

const SLASHES = String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`;
const HASH = String.raw`#[^\n]*`;
/** In a shell `#` starts a comment only at the start of a word: `$#` and `a#b` are not comments. */
const SHELL_HASH = String.raw`(?<![^\s;(|&])#[^\n]*`;

const SCRIPT = family(SLASHES, `${QUOTED}|\`(?:[^\`\\\\]|\\\\[\\s\\S])*\`?`,
  "abstract any as async await boolean break case catch class const constructor continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let namespace never new null number object of private protected public readonly return satisfies set static string super switch symbol this throw true try type typeof undefined unknown var void while yield");
const C_LIKE = family(SLASHES, QUOTED,
  "abstract auto bool boolean break byte case catch char class const constexpr continue default delete do double else enum explicit extends extern false final finally float for friend goto if implements import inline instanceof int interface internal long namespace new null nullptr object operator override package private protected public readonly return short signed sizeof static struct super switch template this throw throws true try typedef typename union unsigned using var virtual void volatile while " +
  "fun val when is in out data sealed companion suspend func let guard defer protocol extension self nil init echo function foreach as use trait string async await");
const GO = family(SLASHES, `${QUOTED}|\`[^\`]*\`?`,
  "break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var");
const RUST = family(SLASHES, String.raw`"(?:[^"\\]|\\[\s\S])*"?`,
  "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while");
const PYTHON = family(HASH, `"""[\\s\\S]*?(?:"""|$)|'''[\\s\\S]*?(?:'''|$)|${QUOTED}`,
  "False None True and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield");
const RUBY = family(HASH, QUOTED,
  "alias and begin break case class def do else elsif end ensure false for if in module next nil not or redo require rescue retry return self super then true undef unless until when while yield");
const SHELL = family(SHELL_HASH, String.raw`"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?`,
  "case do done elif else esac export fi for function if in local readonly return select set then unset until while");
const DATA = family(HASH, QUOTED, "true false null yes no on off");
const JSON_LIKE = family(SLASHES, QUOTED, "true false null");
const SQL = family(String.raw`--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`, String.raw`'(?:[^']|'')*'?`,
  "add all alter and as asc begin between by case check column commit constraint create cross database default delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer primary references returning right rollback select set table then transaction union unique update values view when where with", true);
const CSS = family(String.raw`\/\*[\s\S]*?(?:\*\/|$)`, QUOTED, "important");

const FAMILIES: Record<string, Family> = {};
const name = (family: Family, names: string): void => {
  for (const lang of names.split(" ")) FAMILIES[lang] = family;
};
name(SCRIPT, "js jsx mjs cjs javascript ts tsx mts cts typescript");
name(C_LIKE, "c h cpp cc cxx hpp c++ java cs csharp kotlin kt swift php dart scala objc");
name(GO, "go golang");
name(RUST, "rust rs");
name(PYTHON, "python py python3");
name(RUBY, "ruby rb");
name(SHELL, "sh bash zsh shell console fish");
name(DATA, "yaml yml toml ini conf dockerfile makefile make properties env");
name(JSON_LIKE, "json jsonc json5");
name(SQL, "sql postgres postgresql mysql sqlite");
name(CSS, "css scss less");

/** The languages that get colour, by the names that follow a fence. */
export function knowsLanguage(lang: string | undefined): boolean {
  return lang !== undefined && Object.hasOwn(FAMILIES, lang.toLowerCase());
}

/**
 * `code` as a row of pieces that, put together again, are exactly `code`.
 * An unknown language, or a very long block, comes back as one plain piece.
 */
export function highlight(code: string, lang: string | undefined): Token[] {
  const family = lang !== undefined && Object.hasOwn(FAMILIES, lang.toLowerCase()) ? FAMILIES[lang.toLowerCase()] : undefined;
  if (!family || code.length > MOST_COLOURED) return code ? [{ kind: null, text: code }] : [];

  const tokens: Token[] = [];
  const push = (kind: TokenKind | null, text: string): void => {
    const last = tokens.at(-1);
    // Plain text next to plain text is one piece: fewer nodes to build.
    if (kind === null && last?.kind === null) last.text += text;
    else if (text) tokens.push({ kind, text });
  };
  let at = 0;
  for (const match of code.matchAll(family.pattern)) {
    const groups = match.groups ?? {};
    push(null, code.slice(at, match.index));
    const text = match[0];
    if (groups.comment !== undefined) push("comment", text);
    else if (groups.string !== undefined) push("string", text);
    else if (groups.number !== undefined) push("number", text);
    else push(family.keywords.has(family.anyCase ? text.toLowerCase() : text) ? "keyword" : null, text);
    at = match.index + text.length;
  }
  push(null, code.slice(at));
  return tokens;
}
