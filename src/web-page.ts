// The web portal page, its service worker and its web app manifest, served by src/web.ts at GET /, GET /sw.js
// and GET /manifest.webmanifest. The page and the worker live in
// src/app.html and src/sw.js so they can be written as ordinary JavaScript; both are read once at startup.
// Assets are compressed once. The page names each library by its content hash so upgrades invalidate the browser cache.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const { resolve } = createRequire(import.meta.url);

// Each encoding represents the same text, so the weak validator works across encoding changes.
function asset(type: string, text: string) {
	const hash = createHash("sha256").update(text).digest("base64url");
	const identity = Buffer.from(text);
	const br = brotliCompressSync(identity, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
	return { type: type + "; charset=utf-8", hash, etag: `W/"${hash}"`, identity, br, gzip: gzipSync(identity) };
}

export const SERVICE_WORKER = readFileSync(join(import.meta.dirname, "sw.js"), "utf8");
// The web app manifest at /manifest.webmanifest. iOS and iPadOS give a Home Screen web app Web Push only
// when its manifest asks for a standalone display; without one, the page has no PushManager there.
export const MANIFEST = JSON.stringify({
	name: "cua-bot",
	short_name: "cua-bot",
	start_url: "/",
	scope: "/",
	display: "standalone",
	background_color: "#F4F6F8",
	theme_color: "#F4F6F8",
});
const libraries = new Map([
	["/marked.js", readFileSync(join(dirname(resolve("marked")), "marked.umd.js"), "utf8")],
	["/purify.js", readFileSync(resolve("dompurify/purify.min.js"), "utf8")],
	["/wav-encode.js", readFileSync(resolve("@audio/encode-wav"), "utf8")],
]);

export const assets = new Map([
	["/sw.js", asset("text/javascript", SERVICE_WORKER)],
	["/manifest.webmanifest", asset("application/manifest+json", MANIFEST)],
]);
let page = readFileSync(join(import.meta.dirname, "app.html"), "utf8");
for (const [path, text] of libraries) {
	const script = asset("text/javascript", text);
	assets.set(path, script);
	page = page.replaceAll(`"${path}"`, `"${path}?v=${script.hash}"`);
}
assets.set("/", asset("text/html", page));
