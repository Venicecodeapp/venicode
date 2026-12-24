import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { userDir, visible } from "@venicode/core";

/**
 * Update check — the whole design in one place, because this is the only
 * code in venicode that touches the network for a reason other than inference.
 *
 * It is a plain GET of a static JSON file. No query string, no headers that
 * identify the user, no POST body, no install id, no version reported
 * upstream: the server learns nothing it would not learn from any CDN hit,
 * and we keep no record. The comparison happens here.
 *
 * It is also allowed to fail silently and often: offline, behind a proxy,
 * rate-limited, CI — all of these simply mean no notice this run.
 */
/**
 * Where the version manifest lives: a static file on the project's own
 * domain, served with the site (site/latest.json). Only ever an address we
 * hold — whoever controls it decides what this notice says. An empty value
 * means no check at all, no request.
 */
export const MANIFEST_URL: string = "https://venicode.com/latest.json";
const TIMEOUT_MS = 2000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface UpdateNotice {
  current: string;
  latest: string;
  /** A major bump is a "new season"; anything smaller is an "errata". */
  kind: "errata" | "new season";
  url?: string;
}

export interface UpdateCheckOptions {
  current: string;
  /** Defaults to MANIFEST_URL; tests point it elsewhere. */
  manifestUrl?: string;
  /** Explicit opt-out, e.g. from `--no-update-check`. */
  disabled?: boolean;
  env?: Record<string, string | undefined>;
  cachePath?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface Cache {
  checkedAt: number;
  latest: string;
  url?: string;
}

export function defaultCachePath(): string {
  return join(userDir(), "update-cache.json");
}

/**
 * Reasons to stay quiet. CI and non-interactive runs are included because a
 * version notice in a build log is noise at best and a broken diff at worst.
 */
export function updateCheckDisabled(env: Record<string, string | undefined>): boolean {
  return Boolean(env.VENICODE_NO_UPDATE_CHECK || env.CI || env.NO_UPDATE_NOTIFIER);
}

/** Returns a notice only when a newer version exists. Never throws. */
export async function checkForUpdate(opts: UpdateCheckOptions): Promise<UpdateNotice | null> {
  const env = opts.env ?? process.env;
  const manifestUrl = opts.manifestUrl ?? MANIFEST_URL;
  if (!manifestUrl || opts.disabled || updateCheckDisabled(env)) return null;

  const now = opts.now ?? Date.now;
  const cachePath = opts.cachePath ?? defaultCachePath();
  const cached = await readCache(cachePath);

  let latest: string | undefined;
  let url: string | undefined;

  if (cached && now() - cached.checkedAt < CACHE_TTL_MS) {
    latest = cached.latest;
    url = cached.url;
  } else {
    const fetched = await fetchManifest(manifestUrl, opts.fetchImpl ?? fetch);
    if (!fetched) return null;
    latest = fetched.latest;
    url = fetched.url;
    await writeCache(cachePath, { checkedAt: now(), latest, ...(url ? { url } : {}) });
  }

  if (!latest || compareVersions(latest, opts.current) <= 0) return null;

  return {
    current: opts.current,
    latest,
    kind: major(latest) > major(opts.current) ? "new season" : "errata",
    ...(url ? { url } : {}),
  };
}

export function formatNotice(notice: UpdateNotice): string {
  const headline =
    notice.kind === "new season"
      ? `A new season is out: venicode ${notice.latest} (you have ${notice.current}).`
      : `Errata available: venicode ${notice.latest} (you have ${notice.current}).`;
  // Both were checked when they were read. This is the line that reaches the
  // terminal, so it does not rely on that.
  return visible(notice.url ? `${headline}\n${notice.url}` : headline);
}

/**
 * A version is three numbers and nothing else. The manifest is text from the
 * network, printed on a terminal: anything after the numbers could be an
 * escape code, and a looser pattern would let it through.
 */
function versionOf(value: unknown): string | null {
  return typeof value === "string" && /^v?\d+\.\d+\.\d+$/.test(value) ? value.replace(/^v/, "") : null;
}

/** A link is shown only if it is an https address made of printable characters. */
function linkOf(value: unknown): string | undefined {
  return typeof value === "string" && /^https:\/\/[\x21-\x7e]+$/.test(value) && URL.canParse(value) ? value : undefined;
}

/**
 * Semver compare, prerelease ignored.
 * Returns >0 when `a` is newer, <0 when older, 0 when the same.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function parts(version: string): number[] {
  return version
    .replace(/^v/, "")
    .split("-")[0]!
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
}

function major(version: string): number {
  return parts(version)[0] ?? 0;
}

async function fetchManifest(
  manifestUrl: string,
  fetchImpl: typeof fetch,
): Promise<{ latest: string; url?: string } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(manifestUrl, {
      signal: controller.signal,
      // No cookies, no cached credentials, nothing that could carry identity.
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return null;
    const { version, url } = body as { version?: unknown; url?: unknown };
    const latest = versionOf(version);
    const link = linkOf(url);
    return latest === null ? null : { latest, ...(link ? { url: link } : {}) };
  } catch {
    return null; // offline, blocked, slow, malformed — all mean "no notice"
  } finally {
    clearTimeout(timer);
  }
}

async function readCache(path: string): Promise<Cache | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    // The cache is a file anyone can have written, an older venicode included:
    // it is held to the same rules as the manifest it came from.
    const { checkedAt, latest, url } = parsed as { checkedAt?: unknown; latest?: unknown; url?: unknown };
    const version = versionOf(latest);
    const link = linkOf(url);
    if (typeof checkedAt !== "number" || version === null) return null;
    return { checkedAt, latest: version, ...(link ? { url: link } : {}) };
  } catch {
    return null;
  }
}

async function writeCache(path: string, cache: Cache): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(cache), "utf8");
  } catch {
    // A cache we cannot write just means we check again next run.
  }
}
