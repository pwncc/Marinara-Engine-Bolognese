// REagent's web tools: `web_search` (pages, pictures, Danbooru and e621 posts and tags) and
// `fetch_url` (a page as text with its links and pictures kept, or a picture saved into the
// workspace where the image tools can use it as a reference).
//
// A page is read over plain HTTP first. When that comes back refused or empty (pages built by
// scripts, sites that only answer browsers) the installed browser reads it instead; Fandom wikis,
// which refuse both, are read through their own API.
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringOrEmpty as str } from "@marinara-engine/shared";
import { logger } from "../../lib/logger.js";
import { isAllowedImageBuffer } from "../../utils/image-sniffing.js";
import { optimizeNoodleVisionImage } from "../noodle/noodle-vision.js";
import { decodeHtmlEntities, stripHtml } from "../professor-mari/fandom-mediawiki/html-text.js";
import { looksLikeBotCheck, renderInBrowser } from "./reagent-browser.js";
import { REAGENT_MAX_IMAGE_BYTES } from "./reagent-workspace.js";

export const REAGENT_WEB_DIR = "web";
const KEPT_WEB_IMAGES = 60;
const FETCH_TIMEOUT_MS = 25_000;
const MAX_PAGE_BYTES = 6 * 1024 * 1024;
const DEFAULT_PAGE_CHARS = 12_000;
const MAX_PAGE_CHARS = 60_000;
const SHEET_CELL = 224;
const SHEET_COLUMNS = 4;
const MAX_SHEET_PICTURES = 12;

/** Says who is asking; Danbooru, e621 and Wikipedia answer this and refuse a made-up browser. */
const HONEST_USER_AGENT = "Mozilla/5.0 (compatible; MarinaraEngine REagent)";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

export interface ReagentWebMedia {
  kind: "image";
  name: string;
  dataUrl: string;
  mimeType: string;
}

export interface ReagentWebOutcome {
  text: string;
  media: ReagentWebMedia[];
}

export interface ReagentWebContext {
  workspaceDir: string;
  signal?: AbortSignal;
}

const int = (value: unknown, fallback: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.floor(typeof value === "number" && Number.isFinite(value) ? value : fallback)));
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
/** A fragment's text on one line; emphasis tags go without leaving a gap before the next comma. */
const inlineText = (html: string) => oneLine(stripHtml(html.replace(/<\/?(?:b|strong|em|i|span|mark)\b[^>]*>/gi, "")));

function attribute(tag: string, name: string) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
}

function absoluteUrl(raw: string, base: string) {
  try {
    const url = new URL(decodeHtmlEntities(raw.trim()), base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

/** A page's HTML as text that keeps what a reader navigates by: headings, links and pictures. */
export function htmlToReadableText(html: string, baseUrl: string): { title?: string; text: string } {
  const title = oneLine(decodeHtmlEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "")) || undefined;
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const src = absoluteUrl(attribute(tag, "src") || attribute(tag, "data-src"), baseUrl);
      const width = Number(attribute(tag, "width"));
      if (!src || (width > 0 && width < 48)) return " ";
      return ` ![${oneLine(decodeHtmlEntities(attribute(tag, "alt"))).slice(0, 80)}](${src}) `;
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_match, attributes: string, inner: string) => {
      const label = inlineText(inner);
      if (!label) return " ";
      const href = absoluteUrl(attribute(` ${attributes}`, "href"), baseUrl);
      return href && href.split("#")[0] !== baseUrl.split("#")[0] ? `[${label}](${href})` : label;
    })
    .replace(/<h([1-6])\b[^>]*>/gi, (_match, level: string) => `\n\n${"#".repeat(Number(level))} `);
  return { title, text: stripHtml(body) };
}

/** The same reading, done inside a rendered page (so hidden parts stay out and lazy pictures count). */
const EXTRACT_SCRIPT = `(() => {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "IFRAME", "CANVAS", "HEAD"]);
  const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "ASIDE", "MAIN", "HEADER", "FOOTER", "NAV", "UL", "OL", "TABLE", "TR", "BLOCKQUOTE", "PRE", "FIGURE", "DL", "DT", "DD", "FORM"]);
  const abs = (raw) => { try { const u = new URL(raw, location.href); return /^https?:$/.test(u.protocol) ? u.href : ""; } catch { return ""; } };
  const here = location.href.split("#")[0];
  let budget = 40000;
  const read = (node) => {
    if (node.nodeType === 3) return node.nodeValue.replace(/\\s+/g, " ");
    if (node.nodeType !== 1 || SKIP.has(node.tagName.toUpperCase()) || budget-- < 0) return "";
    if (node.checkVisibility && !node.checkVisibility()) return "";
    const tag = node.tagName;
    if (tag === "IMG") {
      const src = abs(node.currentSrc || node.src || node.dataset.src || "");
      if (!src || (node.naturalWidth || node.width || 99) < 48) return " ";
      return " ![" + (node.alt || "").replace(/\\s+/g, " ").trim().slice(0, 80) + "](" + src + ") ";
    }
    if (tag === "BR") return "\\n";
    let inner = "";
    for (const child of node.childNodes) inner += read(child);
    if (node.shadowRoot) for (const child of node.shadowRoot.childNodes) inner += read(child);
    if (tag === "A") {
      const label = inner.replace(/\\s+/g, " ").trim();
      const href = abs(node.getAttribute("href") || "");
      if (!label) return " ";
      return href && href.split("#")[0] !== here ? "[" + label + "](" + href + ")" : label;
    }
    if (/^H[1-6]$/.test(tag)) return "\\n\\n" + "#".repeat(Number(tag[1])) + " " + inner.trim() + "\\n";
    if (tag === "LI") return "\\n- " + inner.trim();
    if (tag === "TD" || tag === "TH") return inner.trim() + " | ";
    return BLOCK.has(tag) ? "\\n" + inner + "\\n" : inner;
  };
  const text = read(document.body || document.documentElement)
    .replace(/[ \\t\\f\\v]+/g, " ").replace(/ *\\n */g, "\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
  return { text, plain: (document.body ? document.body.innerText : "").length };
})()`;

async function request(url: string, context: ReagentWebContext, headers: Record<string, string>) {
  const signals = [AbortSignal.timeout(FETCH_TIMEOUT_MS), ...(context.signal ? [context.signal] : [])];
  const response = await fetch(url, {
    signal: AbortSignal.any(signals),
    redirect: "follow",
    headers: { "accept-language": "en-US,en;q=0.9", ...headers },
  });
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > REAGENT_MAX_IMAGE_BYTES) throw new Error(`The file is ${declared} bytes; the limit is 20 MB.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  return { response, bytes, type: (response.headers.get("content-type") ?? "").toLowerCase() };
}

const getJson = async (url: string, context: ReagentWebContext) => {
  const { response, bytes } = await request(url, context, {
    "user-agent": HONEST_USER_AGENT,
    accept: "application/json",
  });
  let body: unknown = null;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch {
    // Reported below with the status.
  }
  return { status: response.status, body };
};

// ── Pictures ──

async function asPicture(bytes: Buffer): Promise<{ buffer: Buffer; ext: string } | null> {
  const known = isAllowedImageBuffer(bytes);
  if (known && ["png", "jpg", "webp"].includes(known.ext)) return { buffer: bytes, ext: known.ext };
  try {
    // AVIF, GIF and the rest become a PNG (an animation's first frame), which every image tool reads.
    const sharp = (await import("sharp")).default;
    return { buffer: await sharp(bytes, { animated: false }).png().toBuffer(), ext: "png" };
  } catch {
    return null;
  }
}

async function pruneWebImages(workspaceDir: string) {
  const dir = join(workspaceDir, REAGENT_WEB_DIR);
  const names = await readdir(dir).catch(() => [] as string[]);
  if (names.length <= KEPT_WEB_IMAGES) return;
  const aged = await Promise.all(
    names.map(async (name) => ({ name, at: (await stat(join(dir, name)).catch(() => null))?.mtimeMs ?? 0 })),
  );
  aged.sort((a, b) => b.at - a.at);
  await Promise.all(aged.slice(KEPT_WEB_IMAGES).map((entry) => unlink(join(dir, entry.name)).catch(() => {})));
}

async function savePicture(bytes: Buffer, url: string, context: ReagentWebContext): Promise<ReagentWebOutcome> {
  const picture = await asPicture(bytes);
  if (!picture) throw new Error("The address answered with something that is not a readable picture.");
  const stem =
    decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "")
      .replace(/\.[a-z0-9]{2,5}$/i, "")
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .toLowerCase() || "picture";
  const path = `${REAGENT_WEB_DIR}/${stem}-${Math.random().toString(36).slice(2, 5)}.${picture.ext}`;
  await mkdir(join(context.workspaceDir, REAGENT_WEB_DIR), { recursive: true });
  await writeFile(join(context.workspaceDir, path), picture.buffer);
  await pruneWebImages(context.workspaceDir);
  const sharp = (await import("sharp")).default;
  const meta = await sharp(picture.buffer)
    .metadata()
    .catch(() => null);
  const dataUrl = await optimizeNoodleVisionImage(picture.buffer);
  return {
    text: JSON.stringify({
      saved: path,
      width: meta?.width,
      height: meta?.height,
      from: url,
      note: "You can see it now. The path works wherever an image path does (a reference or source for the image tools, read_file).",
    }),
    media: dataUrl ? [{ kind: "image", name: path, dataUrl, mimeType: "image/jpeg" }] : [],
  };
}

async function downloadPicture(url: string, context: ReagentWebContext) {
  const host = new URL(url).hostname;
  // Hosts that only serve their pictures to their own pages.
  const referer = host.endsWith("pximg.net") ? "https://www.pixiv.net/" : `${new URL(url).origin}/`;
  const attempts: Array<Record<string, string>> = [
    { "user-agent": HONEST_USER_AGENT, accept: "image/*,*/*" },
    { "user-agent": BROWSER_USER_AGENT, accept: "image/avif,image/webp,image/png,image/*,*/*;q=0.8", referer },
  ];
  for (const headers of attempts) {
    const answer = await request(url, context, headers).catch(() => null);
    if (answer?.response.ok && answer.bytes.length > 0) return answer.bytes;
  }
  return null;
}

/** One picture of numbered thumbnails, so a search can be looked at in a single glance. */
async function contactSheet(urls: string[], context: ReagentWebContext): Promise<ReagentWebMedia[]> {
  const wanted = urls.slice(0, MAX_SHEET_PICTURES);
  if (!wanted.length) return [];
  try {
    const sharp = (await import("sharp")).default;
    const cells = await Promise.all(
      wanted.map(async (url, index) => {
        const bytes = url ? await downloadPicture(url, context) : null;
        if (!bytes) return null;
        const thumb = await sharp(bytes, { animated: false })
          .resize(SHEET_CELL, SHEET_CELL, { fit: "contain", background: "#18181b" })
          .png()
          .toBuffer()
          .catch(() => null);
        if (!thumb) return null;
        const label = Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="34" height="24"><rect width="34" height="24" rx="4" fill="#000" fill-opacity="0.78"/><text x="17" y="18" font-family="Arial, sans-serif" font-size="16" font-weight="700" fill="#fff" text-anchor="middle">${index + 1}</text></svg>`,
        );
        return {
          left: (index % SHEET_COLUMNS) * SHEET_CELL,
          top: Math.floor(index / SHEET_COLUMNS) * SHEET_CELL,
          thumb,
          label,
        };
      }),
    );
    const shown = cells.filter((cell): cell is NonNullable<typeof cell> => cell !== null);
    if (!shown.length) return [];
    const columns = Math.min(SHEET_COLUMNS, wanted.length);
    const rows = Math.ceil(wanted.length / SHEET_COLUMNS);
    const sheet = await sharp({
      create: { width: columns * SHEET_CELL, height: rows * SHEET_CELL, channels: 3, background: "#18181b" },
    })
      .composite(
        shown.flatMap((cell) => [
          { input: cell.thumb, left: cell.left, top: cell.top },
          { input: cell.label, left: cell.left + 4, top: cell.top + 4 },
        ]),
      )
      .jpeg({ quality: 84 })
      .toBuffer();
    return [
      {
        kind: "image",
        name: "search results",
        dataUrl: `data:image/jpeg;base64,${sheet.toString("base64")}`,
        mimeType: "image/jpeg",
      },
    ];
  } catch (error) {
    logger.debug(error, "[reagent/web] Could not build the thumbnail sheet");
    return [];
  }
}

// ── Search ──

export interface WebSearchHit {
  title: string;
  url: string;
  snippet?: string;
}

export function parseDuckDuckGoResults(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const parts = html.split(/(?=<a\b[^>]*\bclass="[^"]*\bresult__a\b)/i).slice(1);
  for (const part of parts) {
    const tag = part.match(/^<a\b[^>]*>/i)?.[0] ?? "";
    const raw = decodeHtmlEntities(attribute(tag, "href"));
    let url = raw.startsWith("//") ? `https:${raw}` : raw;
    try {
      const parsed = new URL(url, "https://duckduckgo.com");
      url = parsed.hostname.endsWith("duckduckgo.com") ? (parsed.searchParams.get("uddg") ?? "") : parsed.href;
    } catch {
      url = "";
    }
    // Sponsored results point at the engine's own redirect.
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue;
    const title = inlineText(part.match(/^<a\b[^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? "");
    const snippet = inlineText(
      part.match(/class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i)?.[1] ?? "",
    );
    if (title) hits.push({ title, url, ...(snippet ? { snippet } : {}) });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Bing wraps result links as bing.com/ck/a?...&u=a1<base64url of the address>. */
export function unwrapBingUrl(raw: string) {
  try {
    const parsed = new URL(decodeHtmlEntities(raw), "https://www.bing.com");
    const wrapped = parsed.hostname.endsWith("bing.com") ? parsed.searchParams.get("u") : null;
    if (!wrapped) return parsed.href;
    return wrapped.startsWith("a1") ? Buffer.from(wrapped.slice(2), "base64url").toString("utf8") : wrapped;
  } catch {
    return "";
  }
}

export function parseBingResults(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  for (const part of html.split(/<li\b[^>]*\bclass="b_algo\b/i).slice(1)) {
    const link = part.match(/<h2[^>]*>\s*(<a\b[^>]*>)([\s\S]*?)<\/a>/i);
    const url = link ? unwrapBingUrl(attribute(link[1] ?? "", "href")) : "";
    if (!link || !/^https?:\/\//.test(url)) continue;
    const snippet = inlineText(part.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "");
    hits.push({ title: inlineText(link[2] ?? ""), url, ...(snippet ? { snippet } : {}) });
    if (hits.length >= limit) break;
  }
  return hits;
}

export interface ImageSearchHit {
  title: string;
  image: string;
  thumbnail: string;
  page: string;
}

export function parseBingImageResults(html: string, limit: number): ImageSearchHit[] {
  const hits: ImageSearchHit[] = [];
  for (const match of html.matchAll(/\sm="(\{[^"]+\})"/g)) {
    try {
      const data = JSON.parse(decodeHtmlEntities(match[1] ?? "")) as Record<string, unknown>;
      const image = str(data.murl);
      if (!/^https?:\/\//.test(image)) continue;
      hits.push({ title: oneLine(str(data.t)), image, thumbnail: str(data.turl), page: str(data.purl) });
    } catch {
      // Not a result card.
    }
    if (hits.length >= limit) break;
  }
  return hits;
}

type SafeSearch = "off" | "moderate" | "strict";

async function searchPages(query: string, limit: number, safe: SafeSearch, context: ReagentWebContext) {
  const duck = new URL("https://html.duckduckgo.com/html/");
  duck.searchParams.set("q", query);
  if (safe !== "moderate") duck.searchParams.set("kp", safe === "off" ? "-2" : "1");
  const first = await request(duck.href, context, { "user-agent": BROWSER_USER_AGENT, accept: "text/html" }).catch(
    () => null,
  );
  const fromDuck = first?.response.ok ? parseDuckDuckGoResults(first.bytes.toString("utf8"), limit) : [];
  if (fromDuck.length) return { source: "DuckDuckGo", results: fromDuck };
  // DuckDuckGo answers a burst of searches with a puzzle page; Bing takes over.
  const bing = new URL("https://www.bing.com/search");
  bing.searchParams.set("q", query);
  bing.searchParams.set("adlt", safe);
  const second = await request(bing.href, context, {
    "user-agent": BROWSER_USER_AGENT,
    accept: "text/html",
    cookie: `SRCHHPGUSR=ADLT=${safe === "off" ? "OFF" : safe === "strict" ? "STRICT" : "DEMOTE"}`,
  });
  return { source: "Bing", results: parseBingResults(second.bytes.toString("utf8"), limit) };
}

async function searchPictures(query: string, limit: number, safe: SafeSearch, context: ReagentWebContext) {
  const bing = new URL("https://www.bing.com/images/search");
  bing.searchParams.set("q", query);
  bing.searchParams.set("form", "HDRSC2");
  bing.searchParams.set("adlt", safe);
  const answer = await request(bing.href, context, {
    "user-agent": BROWSER_USER_AGENT,
    accept: "text/html",
    cookie: `SRCHHPGUSR=ADLT=${safe === "off" ? "OFF" : safe === "strict" ? "STRICT" : "DEMOTE"}`,
  });
  return parseBingImageResults(answer.bytes.toString("utf8"), limit);
}

const clipTags = (value: unknown, limit = 600) => {
  const text = Array.isArray(value) ? value.join(" ") : str(value);
  return text.length > limit ? `${text.slice(0, limit)} …` : text;
};

export function formatDanbooruPosts(body: unknown) {
  if (!Array.isArray(body)) return [];
  return (body as Array<Record<string, unknown>>).map((post, index) => ({
    n: index + 1,
    page: `https://danbooru.donmai.us/posts/${post.id}`,
    image: str(post.large_file_url) || str(post.file_url) || undefined,
    preview: str(post.preview_file_url),
    size: `${post.image_width}x${post.image_height}`,
    rating: post.rating,
    score: post.score,
    characters: clipTags(post.tag_string_character, 200) || undefined,
    from: clipTags(post.tag_string_copyright, 200) || undefined,
    artist: clipTags(post.tag_string_artist, 120) || undefined,
    tags: clipTags(post.tag_string_general),
  }));
}

/** e621 has answered in two shapes: `{ posts: [{ file, sample, tags: { general, … } }] }` and a bare list with `files` and flat tags. */
export function formatE621Posts(body: unknown) {
  const posts = Array.isArray(body) ? body : (body as { posts?: unknown } | null)?.posts;
  if (!Array.isArray(posts)) return [];
  return (posts as Array<Record<string, any>>).map((post, index) => {
    const files = post.files ?? {};
    const original = files.original ?? post.file ?? {};
    const typed = Array.isArray(post.tags) ? null : (post.tags ?? {});
    const ext = str(files.meta?.ext) || str(post.file?.ext);
    return {
      n: index + 1,
      page: `https://e621.net/posts/${post.id}`,
      image: str(files.sample?.jpg) || str(post.sample?.url) || str(original.url) || undefined,
      preview: str(files.preview?.jpg) || str(post.preview?.url),
      size: `${original.width}x${original.height}`,
      ...(["webm", "mp4"].includes(ext) ? { video: str(original.url) } : {}),
      rating: post.rating,
      score: post.stats?.score?.total ?? post.score?.total,
      species: clipTags(typed?.species, 200) || undefined,
      characters: clipTags(typed?.character, 200) || undefined,
      from: clipTags(typed?.copyright, 200) || undefined,
      artist: clipTags(typed?.artist, 120) || undefined,
      tags: clipTags(typed ? typed.general : post.tags, typed ? 600 : 900),
    };
  });
}

const SEARCH_KINDS = ["web", "images", "danbooru", "e621", "danbooru_tags", "e621_tags"] as const;

export async function reagentWebSearch(
  args: Record<string, unknown>,
  context: ReagentWebContext,
): Promise<ReagentWebOutcome> {
  const query = oneLine(str(args.query)).slice(0, 400);
  if (!query) throw new Error("query is required.");
  const kind = (SEARCH_KINDS as readonly string[]).includes(str(args.kind)) ? str(args.kind) : "web";
  const safe: SafeSearch = args.safe === "off" || args.safe === "strict" ? args.safe : "moderate";

  if (kind === "web") {
    const { source, results } = await searchPages(query, int(args.limit, 8, 1, 20), safe, context);
    return { text: JSON.stringify({ query, source, results }), media: [] };
  }

  if (kind === "images") {
    const results = await searchPictures(query, int(args.limit, 12, 1, 24), safe, context);
    const media = await contactSheet(
      results.map((hit) => hit.thumbnail),
      context,
    );
    return {
      text: JSON.stringify({
        query,
        source: "Bing Images",
        ...(media.length
          ? {
              sheet: `The attached picture shows the first ${Math.min(results.length, MAX_SHEET_PICTURES)} results, numbered.`,
            }
          : {}),
        results: results.map(({ title, image, page }, index) => ({ n: index + 1, title, image, page })),
        next: "fetch_url on a result's image address saves it into the workspace and shows it at full size.",
      }),
      media,
    };
  }

  if (kind === "danbooru_tags" || kind === "e621_tags") {
    const site = kind === "danbooru_tags" ? "https://danbooru.donmai.us" : "https://e621.net";
    const pattern = query.replace(/\s+/g, "_").toLowerCase();
    const limit = int(args.limit, 15, 1, 40);
    const find = async (matches: string) => {
      const { status, body } = await getJson(
        `${site}/tags.json?search[name_matches]=${encodeURIComponent(matches)}&search[order]=count&limit=${limit}`,
        context,
      );
      if (!Array.isArray(body)) throw new Error(`The tag search answered ${status}.`);
      return body as Array<Record<string, unknown>>;
    };
    // Tags that start with the word first: "latte" inside "splatter" is not what was asked for.
    let body = await find(pattern.includes("*") ? pattern : `${pattern}*`);
    if (!body.length && !pattern.includes("*")) body = await find(`*${pattern}*`);
    return {
      text: JSON.stringify({
        query: pattern,
        source: kind === "danbooru_tags" ? "Danbooru tags" : "e621 tags",
        // A tag's post count says how well an image model trained on the site knows it.
        tags: body.map((tag) => ({ tag: tag.name, posts: tag.post_count })),
      }),
      media: [],
    };
  }

  const limit = int(args.limit, 8, 1, 20);
  const tags = encodeURIComponent(query);
  const { status, body } = await getJson(
    kind === "danbooru"
      ? `https://danbooru.donmai.us/posts.json?tags=${tags}&limit=${limit}`
      : `https://e621.net/posts.json?tags=${tags}&limit=${limit}`,
    context,
  );
  const results = kind === "danbooru" ? formatDanbooruPosts(body) : formatE621Posts(body);
  if (!results.length) {
    const reason = oneLine(str((body as { message?: unknown } | null)?.message));
    return {
      text: JSON.stringify({
        query,
        source: kind,
        results: [],
        note:
          reason ||
          (status >= 400
            ? `The site answered ${status}.`
            : "No posts carry all of these tags. Tags are the site's own, joined by spaces; a _tags search finds the real names."),
        ...(kind === "danbooru" ? { limit: "Danbooru searches take at most two tags without an account." } : {}),
      }),
      media: [],
    };
  }
  const media = await contactSheet(
    results.map((post) => post.preview),
    context,
  );
  return {
    text: JSON.stringify({
      query,
      source: kind,
      ...(media.length ? { sheet: "The attached picture shows these posts, numbered." } : {}),
      results: results.map(({ preview: _preview, ...post }) => post),
      next: "fetch_url on a post's image address saves it into the workspace and shows it at full size.",
    }),
    media,
  };
}

// ── Pages ──

interface PageReading {
  status: number;
  url: string;
  title?: string;
  text: string;
  via: string;
}

function tooThin(status: number, rawLength: number, reading: { title?: string; text: string }) {
  if ([401, 403, 406, 429, 503].includes(status)) return true;
  if (looksLikeBotCheck(reading.title ?? "", reading.text)) return true;
  // A long document with next to no text of its own (menus and link lists aside) is a shell its
  // scripts fill in.
  const prose = reading.text
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
  return rawLength > 4_000 && prose < 400;
}

/** Where a page that only says "redirecting" points (`<meta http-equiv="refresh">`). */
export function metaRefreshTarget(html: string, baseUrl: string) {
  const tag = html.match(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/i)?.[0];
  const target = tag ? attribute(tag, "content").match(/url\s*=\s*['"]?([^'"]+)/i)?.[1] : undefined;
  return target ? absoluteUrl(target, baseUrl) : "";
}

async function readFandomPage(url: URL, context: ReagentWebContext): Promise<PageReading | null> {
  const title = url.pathname.match(/^\/(?:[a-z-]+\/)?wiki\/(.+)$/)?.[1];
  if (!url.hostname.endsWith(".fandom.com") || !title) return null;
  const prefix = url.pathname.slice(0, url.pathname.indexOf("/wiki/"));
  const api = `${url.origin}${prefix}/api.php?action=parse&page=${title}&prop=text&redirects=1&format=json&formatversion=2`;
  const { body } = await getJson(api, context).catch(() => ({ body: null }));
  const parsed = (body as { parse?: { title?: string; text?: string } } | null)?.parse;
  if (!parsed?.text) return null;
  return {
    status: 200,
    url: url.href,
    title: parsed.title,
    text: htmlToReadableText(parsed.text, url.href).text,
    via: "the wiki's API",
  };
}

async function readInBrowser(url: string, context: ReagentWebContext, screenshot: boolean) {
  const page = await renderInBrowser(url, EXTRACT_SCRIPT, { signal: context.signal, screenshot });
  const value = (page.value ?? {}) as { text?: string };
  const reading: PageReading = {
    status: 200,
    url: page.url,
    title: page.title || undefined,
    text: str(value.text),
    via: "browser",
  };
  return { reading, screenshot: page.screenshot };
}

export async function reagentFetchUrl(
  args: Record<string, unknown>,
  context: ReagentWebContext,
  redirects = 0,
): Promise<ReagentWebOutcome> {
  const url = str(args.url).trim();
  if (!/^https?:\/\//i.test(url)) throw new Error("Only http(s) URLs can be fetched.");
  const maxChars = int(args.max_chars, DEFAULT_PAGE_CHARS, 500, MAX_PAGE_CHARS);
  const offset = int(args.offset, 0, 0, 50_000_000);
  const wantScreenshot = args.screenshot === true;
  const forceBrowser = args.browser === true || wantScreenshot;
  const notes: string[] = [];
  let reading: PageReading | null = null;
  let weak: PageReading | null = null;
  let screenshot: Buffer | undefined;

  if (!forceBrowser) {
    for (const userAgent of [HONEST_USER_AGENT, BROWSER_USER_AGENT]) {
      const answer = await request(url, context, {
        "user-agent": userAgent,
        accept: "text/html,application/xhtml+xml,application/json;q=0.9,image/*;q=0.8,*/*;q=0.7",
      }).catch((error: unknown) => {
        notes.push(`Direct request failed: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
      if (!answer) break;
      const { response, bytes, type } = answer;
      if (type.startsWith("image/") || (response.ok && isAllowedImageBuffer(bytes))) {
        if (!response.ok) continue;
        return savePicture(bytes, response.url || url, context);
      }
      if (/^(video|audio)\/|application\/(pdf|zip|octet-stream)/.test(type)) {
        throw new Error(`The address holds ${type} (${bytes.length} bytes), which cannot be read as text.`);
      }
      const text = bytes.subarray(0, MAX_PAGE_BYTES).toString("utf8");
      let current: PageReading;
      if (/html/.test(type) || /^\s*<(!doctype|html)/i.test(text)) {
        const onward = redirects < 3 && text.length < 4_000 ? metaRefreshTarget(text, response.url || url) : "";
        if (onward && onward !== url) return reagentFetchUrl({ ...args, url: onward }, context, redirects + 1);
        const page = htmlToReadableText(text, response.url || url);
        current = { status: response.status, url: response.url || url, ...page, via: "direct" };
        if (tooThin(response.status, text.length, page)) {
          weak = weak && weak.text.length >= current.text.length ? weak : current;
          continue;
        }
      } else {
        let body = text;
        if (/json/.test(type)) {
          try {
            body = JSON.stringify(JSON.parse(text), null, 1);
          } catch {
            // Shown as it came.
          }
        }
        current = { status: response.status, url: response.url || url, text: body, via: "direct" };
        if (!response.ok) {
          weak = current;
          continue;
        }
      }
      reading = current;
      break;
    }
  }

  if (!reading) reading = await readFandomPage(new URL(url), context);

  if (!reading) {
    try {
      const rendered = await readInBrowser(url, context, wantScreenshot);
      screenshot = rendered.screenshot;
      if (looksLikeBotCheck(rendered.reading.title ?? "", rendered.reading.text)) {
        notes.push("The site answered the browser with a bot check it could not pass.");
        weak = weak && weak.text.length > rendered.reading.text.length ? weak : rendered.reading;
      } else {
        reading = rendered.reading;
      }
    } catch (error) {
      notes.push(`Browser: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const page = reading ?? weak;
  if (!page) throw new Error(notes.join(" ") || "The page could not be read.");
  if (!reading)
    notes.push(
      "This is all the site gave. A search result's cached copy, another site or the site's API may have the content.",
    );
  const body = page.text.replace(/\n{3,}/g, "\n\n").trim();
  const part = body.slice(offset, offset + maxChars);
  const left = body.length - offset - part.length;
  const shot = screenshot ? await optimizeNoodleVisionImage(screenshot) : null;
  return {
    text: JSON.stringify({
      status: page.status,
      url: page.url,
      title: page.title,
      read_with: page.via,
      ...(notes.length ? { notes } : {}),
      text: part,
      ...(left > 0 ? { more: `${left} more characters; call again with offset ${offset + part.length}.` } : {}),
    }),
    media: shot ? [{ kind: "image", name: "page screenshot", dataUrl: shot, mimeType: "image/jpeg" }] : [],
  };
}
