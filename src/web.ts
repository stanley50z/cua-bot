// The bot's HTTP surface on 127.0.0.1: the web portal at GET / with its service worker at /sw.js and web app manifest at /manifest.webmanifest, its JSON
// API under /api/ (the bot list and its edits, routines CRUD, each bot's chat history/send/react/stop and the owner's pasted images, the same for
// each topic split out of a bot's chat and the owner's changes to topics, a server-sent event stream of one bot's or topic's live chat state, Web Push subscriptions, the Connections tab's check, start at sign-in, versions and their updates, the bots' model and reasoning effort, and the live screen of the Space the bots last drove, with the owner's control of it), screenshots under /shots/, images bots sent with send_message under /sent/, and the original POST /say. Listens on loopback only, no auth; an HTTPS proxy such as Tailscale Serve can
// reach it under a name in allowedHosts. isOwnRequest refuses requests other sites make through the owner's browser.
// Mutations go through the routines manager and the chat module, so every surface agrees.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, extname, join } from "node:path";
import { brotliCompress, constants, gzip } from "node:zlib";
import Negotiator from "negotiator";
import { WebSocketServer } from "ws";
import type { Context } from "@earendil-works/chord/context";
import type { Cursor } from "@earendil-works/pi-durable";
import { DEFAULT_IMAGE_LIMITS, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { ApprovalError, type Approvals, type EmailEdit } from "./approvals.ts";
import type { Autostart } from "./autostart.ts";
import { BotError, type BotInput, type Bots, DEFAULT_SENT_DIR } from "./bots.ts";
import { type Chat, type ChatImage, type ChatItem, SENT_IMAGE_TYPES, type WhenBusy } from "./chat.ts";
import type { Connections } from "./connections.ts";
import { type Memory, MemoryError, type TagView } from "./memory.ts";
import { DATA_DIR } from "./log.ts";
import type { InputEvent, LiveScreen } from "./live-screen.ts";
import type { ModelSettings } from "./model-settings.ts";
import { ModelsConfigError } from "./models.ts";
import { isSubscription, type Push } from "./push.ts";
import type { ScreenControl } from "./screen-control.ts";
import type { Target, Updates } from "./updates.ts";
import {
	addRoutine,
	deleteRoutine,
	listRoutineViews,
	previewCron,
	routineDir,
	RoutineLimitError,
	RoutineNotFoundError,
	RoutineValidationError,
	runRoutineNow,
	updateRoutine,
} from "./routines.ts";
import { assets } from "./web-page.ts";
import type { createVoice } from "./voice.ts";

const MAX_BODY_BYTES = 64 * 1024;
// POST /api/chat carries pasted images as base64, so it takes far more than the other JSON bodies.
const CHAT_BODY_BYTES = 64 * 1024 * 1024;
// What the model takes inline without a processor to convert other formats.
const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

class HttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function statusFor(error: unknown): number {
	if (error instanceof HttpError || error instanceof BotError) return error.status;
	if (error instanceof ModelsConfigError) return 400;
	if (error instanceof RoutineNotFoundError) return 404;
	if (error instanceof RoutineValidationError) return 400;
	if (error instanceof RoutineLimitError) return 409;
	return 500;
}

// Only negotiate complete responses. Live video and chat events must reach the browser without buffering.
function encoding(req: IncomingMessage) {
	const chosen = new Negotiator(req).encoding(["br", "gzip", "identity"]);
	return chosen === "br" || chosen === "gzip" ? chosen : "identity";
}

// Compress changing data off the event loop. Small replies often cost more with the encoding header.
function sendText(res: ServerResponse, status: number, type: string, text: string) {
	const body = Buffer.from(text);
	res.setHeader("content-type", type + "; charset=utf-8");
	res.setHeader("vary", "Accept-Encoding");
	res.setHeader("cache-control", "no-store");
	res.statusCode = status;
	const format = encoding(res.req);
	const header = "Content-Encoding: " + format + "\r\n";
	if (format === "identity" || body.length <= header.length) return void res.end(body);
	const finish = (error: Error | null, compressed: Buffer) => {
		if (res.destroyed) return;
		if (error || compressed.length + header.length >= body.length) return void res.end(body);
		res.setHeader("content-encoding", format);
		res.end(compressed);
	};
	if (format === "gzip") gzip(body, finish);
	else brotliCompress(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }, finish);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
	sendText(res, status, "application/json", JSON.stringify(value));
}

function sendError(res: ServerResponse, error: unknown): void {
	if (res.headersSent) return void res.end();
	sendJson(res, statusFor(error), { error: messageOf(error) });
}

async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string> {
	req.setEncoding("utf8");
	let body = "";
	for await (const chunk of req) {
		body += chunk;
		if (body.length > limit) throw new HttpError(413, "request body is too large");
	}
	return body;
}

async function readJson(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
	const body = await readBody(req, limit);
	if (body.trim() === "") return undefined;
	try {
		return JSON.parse(body) as unknown;
	} catch {
		throw new HttpError(400, "request body is not valid JSON");
	}
}

// `bot` picks the bot a new routine runs in (the main bot when absent); editing never moves a routine.
function routineInput(body: unknown): { title: string; prompt: string; cron: string; once?: boolean; bot?: number } {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		throw new HttpError(400, "expected a JSON object with title, prompt, and cron");
	}
	const record = body as Record<string, unknown>;
	if (typeof record.title !== "string" || typeof record.prompt !== "string" || typeof record.cron !== "string") {
		throw new HttpError(400, "title, prompt, and cron must be strings");
	}
	if (record.bot !== undefined && record.bot !== null && !Number.isInteger(record.bot)) throw new HttpError(400, "bot must be a bot id");
	if (record.once !== undefined && typeof record.once !== "boolean") throw new HttpError(400, "once must be true or false");
	return {
		title: record.title,
		prompt: record.prompt,
		cron: record.cron,
		...(record.once === true ? { once: true } : {}),
		...(typeof record.bot === "number" ? { bot: record.bot } : {}),
	};
}

export type BotServerDeps = {
	say: (text: string) => Promise<string>;
	context: Context;
	/** Enables /api/bots* and /api/chat*. Absent in tests that only exercise routines. */
	bots?: Bots;
	/** Enables /api/memory*: the tagged memory. */
	memory?: Memory;
	/** The bots, to say who holds which memory tag. */
	memoryBots?: () => { id: number; name: string }[];
	/** Enables /api/approvals* and approval events on the chat stream. Absent when Executor is not configured. */
	approvals?: Approvals;
	/** Fits pasted chat images to the model's limits, converting formats it does not take. Without it, images pass as they are. */
	images?: ImageProcessor;
	/** The bot host's experimental voice setting and Handy transcription. */
	voice?: ReturnType<typeof createVoice>;
	shotsDir?: string;
	/** Where send_message copies the images bots send the owner, served at /sent/<name>. Defaults to data/sent/. */
	sentDir?: string;
	/** Enables GET /api/computer/live: the shown Space's screen as a stream of H.264 access units. */
	live?: LiveScreen;
	/** With `live`, enables POST /api/computer/control and /api/computer/input: the owner driving the shown Space. */
	control?: ScreenControl;
	/** With `control`, enables GET /api/computer/spaces and POST /api/computer/space: the owner picking the Space to show. */
	spaces?: () => Promise<{ id: string; name?: string }[]>;
	/**
	 * With `control`, lets each chat stream tell its page whether the shown Space is the desktop that page's browser
	 * runs on (`here` in the `control` event), so the page turns its live screen off instead of filming itself.
	 * `addresses` reads this computer's network addresses, on each new stream since they change while cua-bot runs;
	 * `isSpace` says whether a Space is this computer's desktop.
	 */
	thisComputer?: { addresses: () => readonly string[]; isSpace: (space: string) => Promise<boolean> };
	/** Enables GET/POST /api/push: the VAPID public key, and a browser's push subscription. */
	push?: Push;
	/** Enables GET /api/connections: this computer, the owner's SSH machines, and the Cua Spaces, checked on each call. */
	connections?: Connections;
	/** Enables GET/PUT /api/autostart: whether start.py runs when the owner signs in to this computer. */
	autostart?: Autostart;
	/** Enables GET /api/versions and POST /api/versions/update: Settings > General's versions and their updates. */
	updates?: Updates;
	/** Enables GET/PUT /api/model: the bots' model and reasoning effort. Also refuses a bot override with no key or sign-in. */
	modelSettings?: ModelSettings;
	/** Host names of HTTPS proxies in front of this server, accepted alongside the loopback names. */
	allowedHosts?: readonly string[];
	log?: (...parts: unknown[]) => void;
};

const SHOT_NAME = /^[\w.-]+\.png$/;
const SENT_NAME = /^[\w-]+\.\w+$/;
// A pane whose socket holds this much unsent video skips to the next keyframe.
const LIVE_BACKLOG_BYTES = 1024 * 1024;
const HISTORY_LIMIT = 50;

// History cursors travel as base64url JSON so the browser treats them as opaque strings.
const encodeCursor = (cursor: Cursor | null) => (cursor === null ? null : Buffer.from(JSON.stringify(cursor)).toString("base64url"));
function decodeCursor(text: string | null): Cursor | undefined {
	if (text === null || text === "") return undefined;
	try {
		return JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Cursor;
	} catch {
		throw new HttpError(400, "before is not a valid history cursor");
	}
}

// POST /api/chat's body: { text, images?, whenBusy? }, where each image is { data (base64), mimeType }; it needs text or an image.
function chatInput(body: unknown): { text: string; images: ChatImage[]; whenBusy: WhenBusy | undefined } {
	const record = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
	const { text = "", images = [], whenBusy } = record;
	if (typeof text !== "string") throw new HttpError(400, "text must be a string");
	if (!Array.isArray(images)) throw new HttpError(400, "images must be a list");
	if (whenBusy !== undefined && whenBusy !== "steer" && whenBusy !== "followUp") throw new HttpError(400, 'whenBusy must be "steer" or "followUp"');
	const parsed = images.map((image: unknown) => {
		const { data, mimeType } = (image ?? {}) as Record<string, unknown>;
		if (typeof data !== "string" || data === "" || typeof mimeType !== "string" || !mimeType.startsWith("image/")) {
			throw new HttpError(400, "each image must be { data, mimeType } with base64 data and an image/* type");
		}
		return { data, mimeType };
	});
	if (text.trim() === "" && parsed.length === 0) throw new HttpError(400, "text must be a non-empty string, or send an image");
	return { text: text.trim() === "" ? "" : text, images: parsed, whenBusy };
}

// Each pasted image as the model can take it: through the processor when there is one, else only formats taken inline.
async function prepareImages(images: ChatImage[], processor: ImageProcessor | undefined): Promise<ChatImage[]> {
	return Promise.all(
		images.map(async ({ data, mimeType }) => {
			if (processor === undefined) {
				if (!INLINE_IMAGE_TYPES.has(mimeType)) throw new HttpError(400, `${mimeType} images are not supported; paste a PNG, JPEG, GIF, or WebP`);
				return { data, mimeType };
			}
			// A plain Uint8Array: a Buffer can sit in Node's shared pool, which the processor's worker cannot be handed.
			const prepared = await processor.prepare(new Uint8Array(Buffer.from(data, "base64")), mimeType, DEFAULT_IMAGE_LIMITS);
			if (prepared === undefined) throw new HttpError(400, "An image could not be read or made small enough for the model.");
			return { data: prepared.data, mimeType: prepared.mimeType };
		}),
	);
}

// One emoji (with any skin tone, variation selector, or joined parts), as the web portal's reaction picker sends it.
const EMOJI = /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️]*$/u;

// POST /api/chat/react's body: { entryId, emoji, on }, plus the optional `bot` routeChat reads.
function reactionInput(body: unknown): { entryId: number; emoji: string; on: boolean } {
	const record = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
	const { entryId, emoji, on } = record;
	if (typeof entryId !== "number" || !Number.isInteger(entryId)) throw new HttpError(400, "entryId must be a reply's entry id");
	if (typeof emoji !== "string" || emoji.length > 16 || !EMOJI.test(emoji)) throw new HttpError(400, "emoji must be one emoji");
	if (typeof on !== "boolean") throw new HttpError(400, "on must be true or false");
	return { entryId, emoji, on };
}

/**
 * Whether a request's browser runs on this computer. The server listens on loopback, so the socket's address is
 * this computer's; a proxy here such as Tailscale Serve names the browser's address in X-Forwarded-For, which is
 * one of this computer's own when the browser opened the proxy's name on this computer. Exported for test/web.test.ts.
 */
export function fromThisComputer(remoteAddress: string | undefined, forwardedFor: string | undefined, addresses: readonly string[]): boolean {
	const client = (forwardedFor?.split(",").at(-1)?.trim() || remoteAddress || "").toLowerCase().replace(/^::ffff:/, "");
	return /^127\./.test(client) || client === "::1" || addresses.some((address) => address.toLowerCase() === client);
}

// One SSE client of one bot's chat: a `live` snapshot right away, then every chat event, the full
// approvals list whenever it changes, the bot list whenever it changes, and the Space on the live screen and who
// drives it (a `control` event with `space`, `owner`, `driving`, and `here`: whether that Space is the desktop this
// client's browser runs on; right away and on every change), until the socket closes.
// One chat's live state for the web portal: a bot's chat or one of its topics' (`chat`), with `bot`'s computer pane from
// its chat and all its topics, the topic list, the bot list, approvals, and who controls the screen.
function streamChat(req: IncomingMessage, res: ServerResponse, chat: Chat, bot: number, bots: Bots, deps: BotServerDeps, deltas: boolean): void {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store, no-transform", "x-accel-buffering": "no", connection: "keep-alive" });
	const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
	send({ type: "live", live: chat.live });
	send({ type: "topics", topics: bots.topics() });
	const { control, thisComputer } = deps;
	const forwarded = req.headers["x-forwarded-for"];
	const local =
		thisComputer !== undefined && fromThisComputer(req.socket.remoteAddress, Array.isArray(forwarded) ? forwarded.at(-1) : forwarded, thisComputer.addresses());
	// Asking a Space for its hostname can take a moment, so only the newest change is sent.
	let changes = 0;
	const sendControl = async () => {
		if (control === undefined) return;
		const change = ++changes;
		const { space } = control;
		const here = local && space !== undefined && (await thisComputer.isSpace(space).catch(() => false));
		if (change === changes && !res.destroyed) send({ type: "control", space, owner: control.owner, driving: control.driving, here });
	};
	void sendControl();
	// EventSource preserves order. Each reconnect starts with a full snapshot, as does any replacement.
	let previous = chat.live;
	const unsubscribe = chat.subscribe((event) => {
		if (!deltas || event.type !== "live") return send(event);
		const { partial, ...rest } = event.live;
		const { partial: prefix, ...prior } = previous;
		previous = event.live;
		if (!partial.startsWith(prefix) || JSON.stringify(rest) !== JSON.stringify(prior)) return send(event);
		if (partial !== prefix) send({ type: "partial", append: partial.slice(prefix.length) });
	}, { computer: false });
	const unwatchComputer = bots.computerFeed(bot, (computer) => send({ type: "computer", computer }));
	const unwatch = deps.approvals?.subscribe((list) => send({ type: "approvals", approvals: list }));
	const unwatchBots = bots.subscribe((list) => send({ type: "bots", bots: list }));
	const unwatchTopics = bots.subscribeTopics((list) => send({ type: "topics", topics: list }));
	const unwatchControl = control?.subscribe(() => void sendControl());
	const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
	req.on("close", () => {
		clearInterval(ping);
		unsubscribe();
		unwatchComputer();
		unwatch?.();
		unwatchBots();
		unwatchTopics();
		unwatchControl?.();
	});
}

// One pane's live screen: each access unit as a 1-byte flag (1 = keyframe), a 4-byte big-endian length,
// then the Annex-B bytes. The response ends when the stream does, and the page reconnects. Once no pane
// watches, nobody can see the screen to drive it, so control goes back to the bots.
function streamLive(res: ServerResponse, live: LiveScreen, control: ScreenControl | undefined, log: BotServerDeps["log"]): void {
	res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" });
	res.flushHeaders();
	const unsubscribe = live.subscribe(
		(frame) => {
			const head = Buffer.alloc(5);
			head.writeUInt8(frame.keyframe ? 1 : 0, 0);
			head.writeUInt32BE(frame.data.byteLength, 1);
			res.write(head);
			res.write(frame.data);
			return res.writableLength < LIVE_BACKLOG_BYTES;
		},
		(reason) => {
			log?.(`live screen ended: ${reason}`);
			res.end();
		},
	);
	res.on("close", () => {
		unsubscribe();
		if (live.watching() === 0 && control?.owner) {
			control.set(false);
			log?.("owner (web): left the live screen, so the bots have the computer again");
		}
	});
}

// The owner driving the shown Space from the expanded live view. POST /api/computer/control with `{ owner }` takes
// control (the bots' on-screen steps wait) or hands it back; POST /api/computer/input with `{ events }`
// performs the owner's mouse and keyboard on the Space, in order, and is refused while the bots have control.
// GET /api/computer/spaces lists the Spaces with the shown one's id; POST /api/computer/space with `{ space }` (an id
// from that list) shows that Space, idle or not.
async function routeControl(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, url: URL, method: string) {
	const { live, control, spaces } = deps;
	if (live === undefined || control === undefined) throw new HttpError(404, "not found");
	if (spaces !== undefined && method === "GET" && url.pathname === "/api/computer/spaces") {
		return sendJson(res, 200, { spaces: await spaces(), shown: control.space ?? null });
	}
	if (method !== "POST") throw new HttpError(404, "not found");
	if (spaces !== undefined && url.pathname === "/api/computer/space") {
		const { space } = ((await readJson(req)) ?? {}) as { space?: unknown };
		if (typeof space !== "string" || !(await spaces()).some((listed) => listed.id === space)) throw new HttpError(400, "space must be the id of a listed Space");
		if (space !== control.space) deps.log?.(`owner (web): put ${space} on the live screen`);
		control.show(space);
		return sendJson(res, 200, { space });
	}
	if (url.pathname === "/api/computer/control") {
		const { owner } = ((await readJson(req)) ?? {}) as { owner?: unknown };
		if (typeof owner !== "boolean") throw new HttpError(400, "owner must be true or false");
		if (owner !== control.owner) deps.log?.(owner ? "owner (web): took control of the computer" : "owner (web): handed the computer back to the bots");
		control.set(owner);
		return sendJson(res, 200, { owner });
	}
	if (url.pathname === "/api/computer/input") {
		drive(live, control, await readJson(req));
		res.writeHead(204).end();
		return;
	}
	throw new HttpError(404, "not found");
}

const INPUT_KINDS = new Set(["text_commit", "key", "pointer", "scroll"]);

// Check ownership on every batch, even on a socket opened before control changed.
function drive(live: LiveScreen, control: ScreenControl, body: unknown) {
	const events = inputEvents(body);
	if (!control.owner) throw new HttpError(409, "take control of the computer first");
	if (!live.input(events)) throw new HttpError(503, "the live screen is not connected yet");
}

// The ordered input channel is independent of the video download. Acknowledgements let the page drain
// outstanding key releases before handing control back, without waiting between keystrokes.
function attachInput(server: Server, live: LiveScreen, control: ScreenControl, hosts: ReadonlySet<string>, log: BotServerDeps["log"]) {
	const inputs = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });
	server.on("upgrade", (req, socket, head) => {
		if (!isOwnRequest(req, hosts)) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
		if (req.url !== "/api/computer/input") return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
		inputs.handleUpgrade(req, socket, head, (client) => {
			client.on("error", (error) => log?.("screen input:", error.message));
			client.on("message", (data) => {
				try {
					drive(live, control, JSON.parse(data.toString()));
					client.send("204");
				} catch (error) {
					client.send(String(error instanceof SyntaxError ? 400 : statusFor(error)));
				}
			});
		});
	});
}

// POST /api/computer/input's body. cua-spacesd checks each event's fields; this keeps out anything but events.
function inputEvents(body: unknown): InputEvent[] {
	const events = body !== null && typeof body === "object" && "events" in body ? body.events : undefined;
	const valid =
		Array.isArray(events) &&
		events.every((event: unknown) => event !== null && typeof event === "object" && "kind" in event && INPUT_KINDS.has(String(event.kind)));
	if (!valid) throw new HttpError(400, "events must be a list of input events");
	return events as InputEvent[];
}

function botInput(body: unknown): BotInput {
	const record = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
	const instructions = record.instructions ?? "";
	if (typeof record.name !== "string" || typeof instructions !== "string") throw new HttpError(400, "name and instructions must be strings");
	const override = (key: "model" | "thinkingLevel") => {
		const value = record[key];
		if (value !== undefined && value !== null && typeof value !== "string") throw new HttpError(400, `${key} must be a string or null`);
		return value;
	};
	const model = override("model");
	const thinkingLevel = override("thinkingLevel");
	const input: BotInput = { name: record.name, instructions, ...(model === undefined ? {} : { model }), ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
	// The ids themselves are checked by bots.ts against its lists.
	const avatar = record.avatar;
	if (avatar === undefined || avatar === null) return { ...input, ...(avatar === null ? { avatar } : {}) };
	const { shape, color } = typeof avatar === "object" ? (avatar as Record<string, unknown>) : {};
	if (typeof shape !== "string" || typeof color !== "string") throw new HttpError(400, "avatar must be {shape, color} or null");
	return { ...input, avatar: { shape, color } };
}

// A bot's body from POST or PUT, with its model override checked against the models that have a key or sign-in.
async function checkedBotInput(req: IncomingMessage, deps: BotServerDeps): Promise<BotInput> {
	const input = botInput(await readJson(req));
	if (typeof input.model === "string") await deps.modelSettings?.check(input.model);
	return input;
}

// The bot list: every bot with its newest message, and adding, editing, pinning, or deleting one.
async function routeBots(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, url: URL, method: string) {
	const bots = deps.bots;
	if (bots === undefined) throw new HttpError(404, "not found");
	if (method === "GET" && url.pathname === "/api/bots") {
		return sendJson(res, 200, { bots: bots.list(), ...(url.searchParams.has("topics") ? { topics: bots.topics() } : {}) });
	}
	if (method === "POST" && url.pathname === "/api/bots") {
		const bot = await bots.create(await checkedBotInput(req, deps));
		deps.log?.(`owner (web): created bot ${bot.name} (${bot.id})`);
		return sendJson(res, 201, bot);
	}
	const id = Number(url.pathname.match(/^\/api\/bots\/(\d+)$/)?.[1]);
	if (Number.isInteger(id) && method === "PUT") {
		const bot = await bots.update(id, await checkedBotInput(req, deps));
		deps.log?.(`owner (web): edited bot ${bot.name} (${bot.id})`);
		return sendJson(res, 200, bot);
	}
	if (Number.isInteger(id) && method === "DELETE") {
		await bots.remove(id);
		deps.log?.(`owner (web): deleted bot ${id}`);
		return void res.writeHead(204).end();
	}
	const pin = Number(url.pathname.match(/^\/api\/bots\/(\d+)\/pin$/)?.[1]);
	if (Number.isInteger(pin) && method === "PUT") {
		const { pinned } = ((await readJson(req)) ?? {}) as { pinned?: unknown };
		if (typeof pinned !== "boolean") throw new HttpError(400, "pinned must be true or false");
		await bots.pin(pin, pinned);
		deps.log?.(`owner (web): ${pinned ? "pinned" : "unpinned"} bot ${pin}`);
		return void res.writeHead(204).end();
	}
	throw new HttpError(404, "not found");
}

const given = (value: unknown) => value !== undefined && value !== null && value !== "";

// A topic id from a query parameter or a JSON field, or undefined when there is none.
function topicId(topic: unknown): number | undefined {
	if (!given(topic)) return undefined;
	const id = Number(topic);
	if (!Number.isInteger(id)) throw new HttpError(400, "topic must be a topic id");
	return id;
}

// `topic` (a query parameter, or a field of a JSON body) picks that topic's chat (src/topics.ts); otherwise `bot` picks
// the bot's, and without either, the main bot's.
async function chatFor(bots: Bots, bot: unknown, topic?: unknown): Promise<Chat> {
	const topicChat = topicId(topic);
	if (topicChat !== undefined) {
		const found = await bots.topic(topicChat);
		if (found === undefined) throw new HttpError(404, "No such topic.");
		return found.chat;
	}
	const id = bot === undefined || bot === null || bot === "" ? undefined : Number(bot);
	if (id !== undefined && !Number.isInteger(id)) throw new HttpError(400, "bot must be a bot id");
	const chat = await bots.chat(id);
	if (chat === undefined) throw new HttpError(404, "No such bot.");
	return chat;
}

function emailEdit(body: unknown): EmailEdit | undefined {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
	const { to, subject, body: text } = body as Record<string, unknown>;
	if (to === undefined && subject === undefined && text === undefined) return undefined;
	if (typeof to !== "string" || typeof subject !== "string" || typeof text !== "string") throw new HttpError(400, "to, subject, and body must be strings");
	return { to, subject, body: text };
}

// Approval cards: list them, and run or drop one. Running happens here, on the owner's click.
async function routeApprovals(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, url: URL, method: string) {
	const approvals = deps.approvals;
	if (approvals === undefined) throw new HttpError(404, "not found");
	if (method === "GET" && url.pathname === "/api/approvals") {
		sendJson(res, 200, { approvals: await approvals.list() });
		return;
	}
	if (url.pathname === "/api/approvals/settings") {
		if (method === "PUT") {
			const { autoLabels } = ((await readJson(req)) ?? {}) as { autoLabels?: unknown };
			if (typeof autoLabels !== "boolean") throw new HttpError(400, "autoLabels must be true or false");
			approvals.setAutoLabels(autoLabels);
			deps.log?.(`owner (web): turned ${autoLabels ? "on" : "off"} applying Gmail labels without asking`);
		} else if (method !== "GET") throw new HttpError(404, "not found");
		sendJson(res, 200, { autoLabels: approvals.autoLabels() });
		return;
	}
	const match = url.pathname.match(/^\/api\/approvals\/([\w-]+)\/(approve|discard)$/);
	if (method === "POST" && match?.[1] !== undefined) {
		const id = match[1];
		try {
			if (match[2] === "approve") {
				const settled = await approvals.approve(id, emailEdit(await readJson(req)));
				deps.log?.(`approval (web): approved ${id}${settled.edited === true ? " with the owner's edits" : ""}: ${settled.status}`);
				sendJson(res, 200, settled);
			} else {
				deps.log?.(`approval (web): discard ${id}`);
				sendJson(res, 200, await approvals.discard(id));
			}
		} catch (error) {
			if (error instanceof ApprovalError) throw new HttpError(409, error.message);
			throw error;
		}
		return;
	}
	throw new HttpError(404, "not found");
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Whether a request came from the web portal or a local client such as say.py, rather than from another site
 * open in the owner's browser. Any page can send a simple POST to 127.0.0.1, and DNS rebinding can point a
 * page's own name there, so a Host that is neither loopback nor allowed, or a foreign Origin, is refused.
 * Browsers set both headers, and pages cannot forge them. An allowed name is an HTTPS proxy in front of this
 * server, such as Tailscale Serve, so its page's origin is https.
 */
function isOwnRequest(req: IncomingMessage, allowedHosts: ReadonlySet<string>): boolean {
	if (req.headers.host === undefined || !URL.canParse(`http://${req.headers.host}`)) return false;
	const { origin } = req.headers;
	const host = new URL(`http://${req.headers.host}`);
	if (LOOPBACK_HOSTS.has(host.hostname)) return origin === undefined || origin === host.origin;
	return allowedHosts.has(host.hostname) && (origin === undefined || origin === new URL(`https://${req.headers.host}`).origin);
}

/** Build the bot's HTTP server. The caller listens on 127.0.0.1 and owns shutdown. */
export function createBotServer(deps: BotServerDeps): Server {
	const allowedHosts = new Set(deps.allowedHosts?.map((name) => name.toLowerCase()));
	const server = createServer(async (req, res) => {
		try {
			if (!isOwnRequest(req, allowedHosts)) throw new HttpError(403, "cross-site request refused");
			await route(req, res, deps);
		} catch (error) {
			sendError(res, error);
		}
	});
	if (deps.live && deps.control) attachInput(server, deps.live, deps.control, allowedHosts, deps.log);
	return server;
}

async function route(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps): Promise<void> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const method = req.method ?? "GET";

	const asset = assets.get(url.pathname);
	if (method === "GET" && asset) {
		const versioned = url.searchParams.get("v") === asset.hash;
		res.setHeader("cache-control", versioned ? "max-age=31536000, immutable" : "no-cache");
		res.setHeader("etag", asset.etag);
		res.setHeader("vary", "Accept-Encoding");
		const tags = req.headers["if-none-match"]?.split(",").map((tag) => tag.trim().replace(/^W\//, ""));
		if (tags?.includes("*") || tags?.includes(`"${asset.hash}"`)) return void res.writeHead(304).end();
		const format = encoding(req);
		if (format !== "identity") res.setHeader("content-encoding", format);
		res.setHeader("content-type", asset.type);
		res.end(asset[format]);
		return;
	}
	if (method === "POST" && url.pathname === "/say") {
		const body = await readBody(req);
		deps.log?.("owner:", body);
		try {
			const answer = await deps.say(body);
			deps.log?.("bot:", answer);
			sendText(res, 200, "text/plain", answer);
		} catch (error) {
			deps.log?.("say failed:", String(error));
			res.writeHead(500).end(String(error));
		}
		return;
	}
	if (method === "GET" && url.pathname.startsWith("/shots/")) {
		const name = decodeURIComponent(url.pathname.slice("/shots/".length));
		if (!SHOT_NAME.test(name)) throw new HttpError(404, "not found");
		const file = await readFile(join(deps.shotsDir ?? join(DATA_DIR, "shots"), name)).catch(() => undefined);
		if (file === undefined) throw new HttpError(404, "not found");
		res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=31536000, immutable" }).end(file);
		return;
	}
	// An image a bot sent with send_message. A rerun of the call rewrites the same bytes, so it caches for good too.
	if (method === "GET" && url.pathname.startsWith("/sent/")) {
		const name = decodeURIComponent(url.pathname.slice("/sent/".length));
		const type = SENT_IMAGE_TYPES.get(extname(name).toLowerCase());
		if (!SENT_NAME.test(name) || type === undefined) throw new HttpError(404, "not found");
		const file = await readFile(join(deps.sentDir ?? DEFAULT_SENT_DIR, name)).catch(() => undefined);
		if (file === undefined) throw new HttpError(404, "not found");
		res.writeHead(200, { "content-type": type, "cache-control": "max-age=31536000, immutable" }).end(file);
		return;
	}
	if (method === "GET" && url.pathname === "/api/computer/live") {
		if (deps.live === undefined) throw new HttpError(404, "not found");
		streamLive(res, deps.live, deps.control, deps.log);
		return;
	}
	if (url.pathname.startsWith("/api/computer/")) return routeControl(req, res, deps, url, method);
	if (url.pathname === "/api/push") return routePush(req, res, deps, method);
	if (url.pathname === "/api/autostart") return routeAutostart(req, res, deps, method);
	if (url.pathname === "/api/voice") return routeVoice(req, res, deps, method);
	if (url.pathname === "/api/model") return routeModel(req, res, deps, method);
	if (url.pathname.startsWith("/api/versions")) return routeVersions(req, res, deps, url, method);
	if (method === "GET" && url.pathname === "/api/connections") {
		if (deps.connections === undefined) throw new HttpError(404, "not found");
		return sendJson(res, 200, await deps.connections());
	}
	if (url.pathname.startsWith("/api/bots")) return routeBots(req, res, deps, url, method);
	if (url.pathname.startsWith("/api/chat")) return routeChat(req, res, deps, url, method);
	if (url.pathname.startsWith("/api/topics")) return routeTopics(req, res, deps, url, method);
	if (url.pathname.startsWith("/api/memory")) return routeMemory(req, res, deps, url, method);
	if (url.pathname.startsWith("/api/approvals")) return routeApprovals(req, res, deps, url, method);
	if (url.pathname.startsWith("/api/")) return routeApi(req, res, deps, url, method);
	throw new HttpError(404, "not found");
}

// Both Add to draft and Send use this route. Only the normal chat route submits a prompt.
async function routeVoice(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, method: string) {
	const { voice } = deps;
	if (!voice) throw new HttpError(404, "not found");
	if (method === "GET") return sendJson(res, 200, { enabled: voice.enabled });
	if (method === "PUT") {
		const body = await readJson(req);
		if (!body || typeof body !== "object" || !("enabled" in body) || typeof body.enabled !== "boolean") {
			throw new HttpError(400, "enabled must be true or false");
		}
		voice.set(body.enabled);
		return sendJson(res, 200, { enabled: voice.enabled });
	}
	if (method !== "POST") throw new HttpError(404, "not found");
	if (!voice.enabled) throw new HttpError(403, "Voice to text is off in Settings > General.");
	if (req.headers["content-type"] !== "audio/wav") throw new HttpError(415, "Expected a WAV recording.");
	const cancel = new AbortController();
	res.once("close", () => { if (!res.writableEnded) cancel.abort(); });
	try {
		const result = await voice.transcribe(req, cancel.signal);
		if (result.cleanupFailed) deps.log?.("voice: Handy cleanup failed, returning the original transcript");
		sendJson(res, 200, result);
	} catch (error) {
		if (!cancel.signal.aborted) deps.log?.("voice:", messageOf(error));
		throw error;
	}
}

// Web Push: the page reads the key to subscribe, then posts the browser's subscription.
async function routePush(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, method: string) {
	const push = deps.push;
	if (push === undefined) throw new HttpError(404, "not found");
	if (method === "GET") return sendJson(res, 200, { publicKey: push.publicKey });
	if (method !== "POST") throw new HttpError(404, "not found");
	const subscription = await readJson(req);
	if (!isSubscription(subscription)) throw new HttpError(400, "body must be a PushSubscription with an https endpoint and keys");
	push.subscribe(subscription);
	deps.log?.(`owner (web): turned on notifications for ${new URL(subscription.endpoint).host}`);
	res.writeHead(204).end();
}

// Settings > General, Start when I sign in: GET reads whether start.py runs at sign-in; PUT {"enabled"} turns it on or off.
async function routeAutostart(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, method: string) {
	const autostart = deps.autostart;
	if (autostart === undefined) throw new HttpError(404, "not found");
	if (method === "GET") return sendJson(res, 200, await autostart.state());
	if (method !== "PUT") throw new HttpError(404, "not found");
	const { enabled } = ((await readJson(req)) ?? {}) as { enabled?: unknown };
	if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
	if (!(await autostart.state()).supported) throw new HttpError(400, "starting at sign-in isn't supported on this OS");
	const state = await autostart.set(enabled);
	deps.log?.(`owner (web): turned ${enabled ? "on" : "off"} start at sign-in (${state.where})`);
	sendJson(res, 200, state);
}

// Settings > General's Versions: GET checks every version again; POST /update {"targets"} starts those updates and
// answers with a fresh check.
async function routeVersions(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, url: URL, method: string) {
	const updates = deps.updates;
	if (updates === undefined) throw new HttpError(404, "not found");
	if (method === "GET" && url.pathname === "/api/versions") return sendJson(res, 200, await updates.check());
	if (method !== "POST" || url.pathname !== "/api/versions/update") throw new HttpError(404, "not found");
	const { targets } = ((await readJson(req)) ?? {}) as { targets?: unknown };
	if (!Array.isArray(targets) || targets.length === 0 || !targets.every((target) => typeof target === "string")) {
		throw new HttpError(400, "targets must be a list of version rows' targets");
	}
	try {
		await updates.start(targets as Target[]);
	} catch (error) {
		throw new HttpError(409, messageOf(error));
	}
	deps.log?.(`owner (web): started updating ${targets.join(", ")}`);
	sendJson(res, 200, await updates.check());
}

// Settings > Model: GET reads the bots' model and reasoning effort; PUT {"model", "thinkingLevel"} changes them.
async function routeModel(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, method: string) {
	const settings = deps.modelSettings;
	if (settings === undefined) throw new HttpError(404, "not found");
	if (method === "GET") return sendJson(res, 200, await settings.state());
	if (method !== "PUT") throw new HttpError(404, "not found");
	const { model, thinkingLevel } = ((await readJson(req)) ?? {}) as { model?: unknown; thinkingLevel?: unknown };
	if (typeof model !== "string" || typeof thinkingLevel !== "string") throw new HttpError(400, "model and thinkingLevel must be strings");
	const state = await settings.set(model, thinkingLevel);
	deps.log?.(`owner (web): set the bots to ${state.model}, reasoning ${state.thinkingLevel}`);
	sendJson(res, 200, state);
}

function factInput(body: unknown): { fact: string; tier: "profile" | "log" } {
	const record = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
	if (typeof record.fact !== "string") throw new HttpError(400, "fact must be a string");
	const tier = record.tier ?? "profile";
	if (tier !== "profile" && tier !== "log") throw new HttpError(400, "tier must be profile or log");
	return { fact: record.fact, tier };
}

// The body's `tags`, or a 400 unless each one exists.
function tagsInput(body: unknown, known: TagView[]): string[] {
	const { tags } = (body ?? {}) as { tags?: unknown };
	if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) throw new HttpError(400, "tags must be a list of tags");
	const missing = tags.find((tag) => !known.some((view) => view.slug === tag));
	if (missing !== undefined) throw new HttpError(400, `No tag is named ${missing}.`);
	return tags;
}

function tagInput(body: unknown): { name: string; bots: number[] } {
	const { name, bots } = (body ?? {}) as { name?: unknown; bots?: unknown };
	if (typeof name !== "string") throw new HttpError(400, "name must be a string");
	if (!Array.isArray(bots) || !bots.every((bot) => Number.isInteger(bot))) throw new HttpError(400, "bots must be a list of bot ids");
	return { name, bots };
}

// The Memory view and Settings > Memory tags: list every fact (log newest first) and every tag; add a fact, or
// edit, retag, or forget one by its text; make, change, or delete one of the owner's tags.
async function routeMemory(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, url: URL, method: string) {
	const memory = deps.memory;
	if (memory === undefined) throw new HttpError(404, "not found");
	const tagViews = () => memory.tagViews(deps.memoryBots?.() ?? []);
	const tagPath = url.pathname.startsWith("/api/memory/tags/") ? decodeURIComponent(url.pathname.slice("/api/memory/tags/".length)) : undefined;
	try {
		if (method === "GET" && url.pathname === "/api/memory") {
			const [{ profile, log }, tags] = await Promise.all([memory.all(), tagViews()]);
			sendJson(res, 200, { profile, log: log.toReversed(), dir: memory.dir, tags });
			return;
		}
		if (method === "POST" && url.pathname === "/api/memory") {
			const body = await readJson(req);
			const { fact, tier } = factInput(body);
			const saved = await memory.remember(fact, tier, tagsInput(body, await tagViews()));
			deps.log?.(`memory (web): ${saved.added ? "added" : "already had"} ${tier} [${saved.fact.tags.join(", ")}]: ${saved.fact.text}`);
			sendJson(res, saved.added ? 201 : 200, saved);
			return;
		}
		if (method === "POST" && url.pathname === "/api/memory/edit") {
			const body = await readJson(req);
			const { fact, tier } = factInput(body);
			const { to } = (body ?? {}) as { to?: unknown };
			if (typeof to !== "string") throw new HttpError(400, "to must be a string");
			const edited = await memory.edit(fact, to, tier);
			if (edited === undefined) throw new HttpError(404, "no saved fact matches that text");
			deps.log?.(`memory (web): edited ${tier}: ${fact} -> ${edited.text}`);
			sendJson(res, 200, { fact: edited });
			return;
		}
		if (method === "POST" && url.pathname === "/api/memory/retag") {
			const body = await readJson(req);
			const { fact, tier } = factInput(body);
			const retagged = await memory.retag(fact, tier, tagsInput(body, await tagViews()));
			if (retagged === undefined) throw new HttpError(404, "no saved fact matches that text");
			deps.log?.(`memory (web): tagged ${tier} [${retagged.tags.join(", ")}]: ${retagged.text}`);
			sendJson(res, 200, { fact: retagged });
			return;
		}
		if (method === "POST" && url.pathname === "/api/memory/forget") {
			const { fact } = factInput(await readJson(req));
			const removed = await memory.forget(fact);
			if (removed.length === 0) throw new HttpError(404, "no saved fact matches that text");
			deps.log?.(`memory (web): forgot ${removed.length}: ${fact}`);
			sendJson(res, 200, { removed });
			return;
		}
		if (method === "POST" && url.pathname === "/api/memory/tags") {
			const { name, bots } = tagInput(await readJson(req));
			const tag = await memory.createTag(name, bots);
			deps.log?.(`memory (web): made tag ${tag.slug}`);
			sendJson(res, 201, { tag });
			return;
		}
		if (method === "PUT" && tagPath !== undefined) {
			const tag = await memory.updateTag(tagPath, tagInput(await readJson(req)));
			if (tag === undefined) throw new HttpError(404, "no such tag");
			deps.log?.(`memory (web): changed tag ${tagPath} -> ${tag.slug}, bots ${tag.bots.join(", ")}`);
			sendJson(res, 200, { tag });
			return;
		}
		if (method === "DELETE" && tagPath !== undefined) {
			if (!(await memory.deleteTag(tagPath))) throw new HttpError(404, "no such tag");
			deps.log?.(`memory (web): deleted tag ${tagPath}`);
			res.writeHead(204).end();
			return;
		}
	} catch (error) {
		if (error instanceof MemoryError) throw new HttpError(400, error.message);
		throw error;
	}
	throw new HttpError(404, "not found");
}

// Scan backwards across storage pages so hidden activity doesn't cost the browser a round trip per page.
// As in app.html's shownTurns, a turn starts with a user, bot or routine. Keep every item for settings changes.
async function historyPage(chat: Chat, limit: number, before: Cursor | undefined, query: URLSearchParams, deps: BotServerDeps, res: ServerResponse) {
	const turns = Number(query.get("turns"));
	if (!Number.isSafeInteger(turns) || turns <= 0) return chat.history(limit, before);
	const tools = query.has("tools");
	const talk = query.has("botTalk");
	const cards = tools || !deps.bots ? undefined : await deps.approvals?.callIds(chat.id, deps.bots.main());
	const delivered = new Set<string>();
	const pages: ChatItem[][] = [];
	let count = 0, visible = false;
	for (;;) {
		const page = await chat.history(limit, before);
		pages.push(page.items);
		for (let i = page.items.length - 1; i >= 0; i--) {
			const item = page.items[i]!;
			switch (item.kind) {
				case "tool":
					if (talk && !item.isError) delivered.add(item.callId);
					break;
				case "assistant":
					visible ||= tools || !!item.text || !!item.error || item.aborted || item.tools.some((call) =>
						cards?.has(call.id) || (call.name === "message_bot" && typeof call.args.text === "string" && delivered.has(call.id)));
					break;
				case "sent-images": case "topic-closed": case "topic-renamed":
					visible = true;
					break;
				case "user": case "bot": case "routine":
					if (visible || item.kind === "user" || (item.kind === "bot" ? talk : query.has("routineRuns"))) count++;
					visible = false;
					break;
			}
		}
		if (page.before === null || count + Number(visible) >= turns || res.destroyed) {
			return { items: pages.reverse().flat(), before: page.before };
		}
		before = page.before;
	}
}

async function routeChat(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, url: URL, method: string) {
	const bots = deps.bots;
	if (bots === undefined) throw new HttpError(404, "not found");
	const bot = url.searchParams.get("bot");
	const topic = url.searchParams.get("topic");
	if (method === "GET" && url.pathname === "/api/chat") {
		const chat = await chatFor(bots, bot, topic);
		const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || HISTORY_LIMIT, 1), 200);
		const before = decodeCursor(url.searchParams.get("before"));
		// A topic's first page also carries the main-chat messages in it, which its view shows above its thread.
		const shown = topicId(topic);
		const [page, messages] = await Promise.all([
			historyPage(chat, limit, before, url.searchParams, deps, res),
			shown === undefined || before !== undefined ? undefined : bots.topicMessages(shown),
		]);
		if (!res.destroyed) sendJson(res, 200, { items: page.items, before: encodeCursor(page.before), live: chat.live, messages });
		return;
	}
	if (method === "POST" && url.pathname === "/api/chat") {
		const body = await readJson(req, CHAT_BODY_BYTES);
		const input = chatInput(body);
		const which = (body as { bot?: unknown }).bot ?? bot;
		const inTopic = (body as { topic?: unknown }).topic ?? topic;
		const chat = await chatFor(bots, which, inTopic);
		const images = await prepareImages(input.images, deps.images);
		deps.log?.(
			`owner (web${given(inTopic) ? `, topic ${String(inTopic)}` : given(which) ? `, bot ${String(which)}` : ""}):`,
			input.text,
			...(images.length === 0 ? [] : [`[${images.length} image${images.length === 1 ? "" : "s"}]`]),
		);
		sendJson(res, 202, await chat.send(input.text, images, input.whenBusy));
		return;
	}
	// An image the owner pasted: ?entry=<user item id>&index=<n>. Entries never change, so it caches for good.
	if (method === "GET" && url.pathname === "/api/chat/image") {
		const entry = Number(url.searchParams.get("entry"));
		const index = Number(url.searchParams.get("index") ?? 0);
		if (!Number.isInteger(entry) || !Number.isInteger(index) || index < 0) throw new HttpError(400, "entry and index must be integers");
		const image = await (await chatFor(bots, bot, topic)).image(entry, index);
		if (image === undefined) throw new HttpError(404, "not found");
		res.writeHead(200, { "content-type": image.mimeType, "cache-control": "max-age=31536000, immutable" }).end(Buffer.from(image.data, "base64"));
		return;
	}
	if (method === "POST" && url.pathname === "/api/chat/react") {
		const body = await readJson(req);
		const { entryId, emoji, on } = reactionInput(body);
		const which = (body as { bot?: unknown }).bot ?? bot;
		const inTopic = (body as { topic?: unknown }).topic ?? topic;
		const done = await (await chatFor(bots, which, inTopic)).react(entryId, emoji, on);
		if (done === undefined) throw new HttpError(404, "No reply with text has that entryId in this chat.");
		deps.log?.(`owner (web${given(inTopic) ? `, topic ${String(inTopic)}` : given(which) ? `, bot ${String(which)}` : ""}): ${on ? "reacted" : "took back"} ${emoji} on entry ${entryId}`);
		sendJson(res, 202, done);
		return;
	}
	if (method === "POST" && url.pathname === "/api/chat/stop") {
		await (await chatFor(bots, bot, topic)).stop();
		res.writeHead(204).end();
		return;
	}
	if (method === "GET" && url.pathname === "/api/chat/events") {
		const chat = await chatFor(bots, bot, topic);
		const shown = topicId(topic);
		const owner = shown === undefined ? (given(bot) ? Number(bot) : bots.main()) : (await bots.topic(shown))?.topic.bot;
		return streamChat(req, res, chat, owner ?? bots.main(), bots, deps, url.searchParams.has("deltas"));
	}
	if (method === "GET" && url.pathname === "/api/chat/computer") {
		sendJson(res, 200, (await (await chatFor(bots, bot, topic)).computer()) ?? { steps: [] });
		return;
	}
	throw new HttpError(404, "not found");
}

// What the owner's topic changes send: a JSON object with these fields, or a TopicError's 400.
function topicInput(body: unknown) {
	const record = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
	const { bot, name, entry } = record;
	if (bot !== undefined && (typeof bot !== "number" || !Number.isInteger(bot))) throw new HttpError(400, "bot must be a bot id");
	if (name !== undefined && typeof name !== "string") throw new HttpError(400, "name must be a string");
	if (entry !== undefined && (typeof entry !== "number" || !Number.isInteger(entry))) throw new HttpError(400, "entry must be a message's entry id");
	return { bot, name, entry } as { bot?: number; name?: string; entry?: number };
}

// Topics (src/topics.ts): POST /api/topics opens one (`{ bot, name, entry? }`), PUT /api/topics/<id> renames it
// (`{ name }`), and POST /api/topics/<id>/assign (`{ entry }`), /close, and /reopen put a main-chat message in it, close
// it (its bot then writes the outcome line), and reopen it. GET /api/topics lists every topic; the chat stream sends the
// list too. Each answers with the topic.
async function routeTopics(req: IncomingMessage, res: ServerResponse, deps: BotServerDeps, url: URL, method: string) {
	const bots = deps.bots;
	if (bots === undefined) throw new HttpError(404, "not found");
	if (method === "GET" && url.pathname === "/api/topics") return sendJson(res, 200, { topics: bots.topics() });
	if (method === "POST" && url.pathname === "/api/topics") {
		const { bot, name, entry } = topicInput(await readJson(req));
		const topic = await bots.openTopic(bot ?? bots.main(), name ?? "", entry);
		deps.log?.(`owner (web): opened topic ${topic.id} "${topic.name}" of bot ${topic.bot}${entry === undefined ? "" : ` with entry ${entry}`}`);
		return sendJson(res, 201, { topic });
	}
	const match = url.pathname.match(/^\/api\/topics\/(\d+)(?:\/(assign|close|reopen))?$/);
	const id = Number(match?.[1]);
	if (match === null) throw new HttpError(404, "not found");
	if (method === "PUT" && match[2] === undefined) {
		const { name } = topicInput(await readJson(req));
		const topic = await bots.renameTopic(id, name ?? "");
		deps.log?.(`owner (web): renamed topic ${id} to "${topic.name}"`);
		return sendJson(res, 200, { topic });
	}
	if (method === "POST" && match[2] === "assign") {
		const { entry } = topicInput(await readJson(req));
		if (entry === undefined) throw new HttpError(400, "entry must be a message's entry id");
		const topic = await bots.assignTopic(id, entry);
		deps.log?.(`owner (web): put entry ${entry} in topic ${id}`);
		return sendJson(res, 200, { topic });
	}
	if (method === "POST" && match[2] === "close") {
		const topic = await bots.closeTopic(id);
		deps.log?.(`owner (web): closed topic ${id}`);
		return sendJson(res, 200, { topic });
	}
	if (method === "POST" && match[2] === "reopen") {
		const topic = await bots.reopenTopic(id);
		deps.log?.(`owner (web): reopened topic ${id}`);
		return sendJson(res, 200, { topic });
	}
	throw new HttpError(404, "not found");
}

async function routeApi(
	req: IncomingMessage,
	res: ServerResponse,
	deps: BotServerDeps,
	url: URL,
	method: string,
): Promise<void> {
	const ctx = deps.context;
	if (method === "GET" && url.pathname === "/api/routines") {
		sendJson(res, 200, { routines: await listRoutineViews(ctx), dir: basename(routineDir()) });
		return;
	}
	if (method === "POST" && url.pathname === "/api/routines") {
		sendJson(res, 201, await addRoutine(routineInput(await readJson(req)), ctx));
		return;
	}
	if (method === "GET" && url.pathname === "/api/preview") {
		const cron = url.searchParams.get("cron") ?? "";
		try {
			sendJson(res, 200, previewCron(cron, url.searchParams.has("once")));
		} catch (error) {
			sendJson(res, 400, { error: messageOf(error) });
		}
		return;
	}
	const match = url.pathname.match(/^\/api\/routines\/([^/]+)(\/run)?$/);
	if (match?.[1] !== undefined) {
		const id = decodeURIComponent(match[1]);
		if (match[2] === "/run" && method === "POST") {
			sendJson(res, 200, await runRoutineNow(id, ctx));
			return;
		}
		if (match[2] === undefined && method === "PUT") {
			sendJson(res, 200, await updateRoutine(id, routineInput(await readJson(req)), ctx));
			return;
		}
		if (match[2] === undefined && method === "DELETE") {
			await deleteRoutine(id, ctx);
			res.writeHead(204).end();
			return;
		}
	}
	throw new HttpError(404, "not found");
}
