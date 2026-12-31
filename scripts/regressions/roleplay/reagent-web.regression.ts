// Guards REagent's web tools.
//
// `fetch_url` used to return a page's bare text, so the writer could not follow a link or see a
// picture, and it had no search at all. These checks cover what it reads from search pages and
// booru answers, that a page keeps its links and pictures, and that a picture's address lands in
// the workspace where the image tools can use it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
  formatDanbooruPosts,
  formatE621Posts,
  htmlToReadableText,
  metaRefreshTarget,
  parseBingImageResults,
  parseBingResults,
  parseDuckDuckGoResults,
  reagentFetchUrl,
  unwrapBingUrl,
} from "../../../packages/server/src/services/reagent/reagent-web.js";
import { looksLikeBotCheck } from "../../../packages/server/src/services/reagent/reagent-browser.js";
import { reagentToolDefinitions } from "../../../packages/server/src/services/reagent/reagent-tools.js";
import { DEFAULT_REAGENT_SETTINGS } from "../../../packages/shared/src/index.js";

// ── a page keeps what a reader navigates by ──
const page = htmlToReadableText(
  `<html><head><title>Fox &amp; friends</title><style>a{}</style></head><body>
   <script>var hidden = "<a href='/nope'>nope</a>";</script>
   <h2>Gallery</h2><p>See <a href="/wiki/Fennec?x=1&amp;y=2">the <b>fennec</b> page</a> and <a href="#top">top</a>.</p>
   <img src="/img/fox.png" alt="A fox"><img src="data:image/png;base64,AAAA"><img src="/pixel.gif" width="1">
   <ul><li>One</li><li><a href="https://other.example/a">Two</a></li></ul></body></html>`,
  "https://site.example/dir/page",
);
assert.equal(page.title, "Fox & friends");
assert.match(page.text, /## Gallery/);
assert.match(page.text, /\[the fennec page\]\(https:\/\/site\.example\/wiki\/Fennec\?x=1&y=2\)/);
assert.match(page.text, /!\[A fox\]\(https:\/\/site\.example\/img\/fox\.png\)/);
assert.match(page.text, /- \[Two\]\(https:\/\/other\.example\/a\)/);
assert.doesNotMatch(page.text, /nope|data:image|pixel\.gif/, "scripts, inline data and tracking pixels stay out");
assert.doesNotMatch(page.text, /\]\(https:\/\/site\.example\/dir\/page#top\)/, "a jump within the page is not a link");

assert.equal(
  metaRefreshTarget(`<meta http-equiv="refresh" content="0;url=/en/docs/">`, "https://docs.example/old.html"),
  "https://docs.example/en/docs/",
);
assert.equal(looksLikeBotCheck("Just a moment...", "anything"), true);
assert.equal(looksLikeBotCheck("Fennec fox", "A long article. ".repeat(200)), false);

// ── search pages ──
const duck = parseDuckDuckGoResults(
  `<div class="result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2Fone&amp;rut=x">First <b>hit</b></a></h2>
   <a class="result__snippet" href="x">About the <b>first</b>.</a></div>
   <div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Sponsored</a></div>
   <div class="result"><a class="result__a" href="https://b.example/two">Second</a></div>`,
  5,
);
assert.deepEqual(duck, [
  { title: "First hit", url: "https://a.example/one", snippet: "About the first." },
  { title: "Second", url: "https://b.example/two" },
]);

const wrapped = `https://www.bing.com/ck/a?!&&p=abc&u=a1${Buffer.from("https://c.example/three?q=1").toString("base64url")}&ntb=1`;
assert.equal(unwrapBingUrl(wrapped), "https://c.example/three?q=1");
assert.deepEqual(
  parseBingResults(
    `<ol><li class="b_algo"><h2><a href="${wrapped.replace(/&/g, "&amp;")}">Third</a></h2><p class="b_lineclamp2">Its text.</p></li></ol>`,
    5,
  ),
  [{ title: "Third", url: "https://c.example/three?q=1", snippet: "Its text." }],
);
const card = JSON.stringify({
  murl: "https://img.example/full.jpg",
  turl: "https://th.example/t.jpg",
  purl: "https://p.example/",
  t: "A fox",
});
assert.deepEqual(parseBingImageResults(`<a class="iusc" m="${card.replace(/"/g, "&quot;")}" href="#"></a>`, 5), [
  {
    title: "A fox",
    image: "https://img.example/full.jpg",
    thumbnail: "https://th.example/t.jpg",
    page: "https://p.example/",
  },
]);

// ── booru answers, both shapes e621 has used ──
const danbooru = formatDanbooruPosts([
  {
    id: 7,
    large_file_url: "https://cdn/l.jpg",
    preview_file_url: "https://cdn/p.jpg",
    image_width: 10,
    image_height: 20,
    rating: "g",
    score: 3,
    tag_string_general: "fox_ears smile",
    tag_string_character: "",
    tag_string_copyright: "original",
    tag_string_artist: "someone",
  },
]);
assert.equal(danbooru[0]?.page, "https://danbooru.donmai.us/posts/7");
assert.equal(danbooru[0]?.tags, "fox_ears smile");
assert.equal(danbooru[0]?.characters, undefined);
const oldShape = formatE621Posts({
  posts: [
    {
      id: 1,
      file: { url: "https://e/f.png", width: 4, height: 5, ext: "png" },
      sample: { url: "https://e/s.jpg" },
      preview: { url: "https://e/p.jpg" },
      score: { total: 9 },
      rating: "s",
      tags: { general: ["solo"], species: ["fennec_fox"] },
    },
  ],
});
assert.deepEqual(
  [oldShape[0]?.image, oldShape[0]?.preview, oldShape[0]?.score, oldShape[0]?.species, oldShape[0]?.tags],
  ["https://e/s.jpg", "https://e/p.jpg", 9, "fennec_fox", "solo"],
);
const newShape = formatE621Posts([
  {
    id: 2,
    files: {
      meta: { ext: "webm" },
      original: { url: "https://e/v.webm", width: 6, height: 7 },
      sample: { jpg: "https://e/s2.jpg" },
      preview: { jpg: "https://e/p2.jpg" },
    },
    stats: { score: { total: 11 } },
    rating: "s",
    tags: ["anthro", "fennec_fox"],
  },
]);
assert.deepEqual(
  [newShape[0]?.image, newShape[0]?.preview, newShape[0]?.score, newShape[0]?.video, newShape[0]?.tags],
  ["https://e/s2.jpg", "https://e/p2.jpg", 11, "https://e/v.webm", "anthro fennec_fox"],
);

// ── both tools are in the web family ──
const names = reagentToolDefinitions({ ...DEFAULT_REAGENT_SETTINGS, enabled: true }).map((tool) => tool.function.name);
assert.ok(names.includes("web_search") && names.includes("fetch_url"));

// ── fetching: a page, a long page in parts, and a picture into the workspace ──
const requireServer = createRequire(new URL("../../../packages/server/package.json", import.meta.url));
const sharp = requireServer("sharp") as typeof import("sharp");
const gif = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#e8a" } })
  .gif()
  .toBuffer();
const server = createServer((request, response) => {
  if (request.url === "/fox.gif") {
    response.writeHead(200, { "content-type": "image/gif" }).end(gif);
  } else if (request.url === "/moved") {
    response.writeHead(200, { "content-type": "text/html" }).end(`<meta http-equiv="refresh" content="0; url=/page">`);
  } else {
    response
      .writeHead(200, { "content-type": "text/html" })
      .end(`<title>Page</title><p>${"Words about foxes. ".repeat(60)}<a href="/fox.gif">the picture</a></p>`);
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const workspaceDir = mkdtempSync(join(tmpdir(), "reagent-web-"));
try {
  const first = JSON.parse((await reagentFetchUrl({ url: `${origin}/moved`, max_chars: 500 }, { workspaceDir })).text);
  assert.equal(first.title, "Page", "a redirecting stub is followed");
  assert.equal(first.read_with, "direct");
  assert.equal(first.text.length, 500);
  assert.match(first.more, /offset 500/);
  const rest = JSON.parse(
    (await reagentFetchUrl({ url: `${origin}/page`, offset: 500, max_chars: 5000 }, { workspaceDir })).text,
  );
  assert.match(rest.text, new RegExp(`\\[the picture\\]\\(${origin}/fox\\.gif\\)$`));
  assert.equal(rest.more, undefined);

  const picture = await reagentFetchUrl({ url: `${origin}/fox.gif` }, { workspaceDir });
  const saved = JSON.parse(picture.text);
  assert.match(saved.saved, /^web\/fox-[a-z0-9]+\.png$/, "a format the image tools cannot read is saved as PNG");
  assert.deepEqual([saved.width, saved.height], [40, 30]);
  assert.ok(existsSync(join(workspaceDir, saved.saved)));
  assert.equal(picture.media.length, 1, "the writer is shown the picture");
} finally {
  await new Promise((resolve) => server.close(resolve));
  rmSync(workspaceDir, { recursive: true, force: true });
}
console.log("REagent reads search pages and booru answers, keeps links and pictures, and saves web pictures.");
