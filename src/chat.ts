// Owner chat over one bot's conversation, for the web portal in src/web.ts.
// src/bots.ts calls createChat({ harness, conversation, context, turns, computer }) once per bot. The server uses history() for
// pages of past messages, send()/stop() for input (send() also takes pasted images, which image() reads back), say() for POST /say,
// react() for the owner's emoji reactions (REACTION entries), computer() for the computer pane, and subscribe()
// for live updates: the streaming partial reply, running tool calls, every new transcript entry, and
// computer pane snapshots while computer_use runs. Entries are normalized to ChatItem so the browser
// never sees provider message shapes.
import { extname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	CompactionEntry,
	type Conversation,
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type Harness,
	InboxDoc,
	LiveDoc,
	type LiveState,
	ResetEntry,
	ToolResultEntry,
	type ToolSlot,
	UserEntry,
	type UserInput,
} from "@earendil-works/pi-durable";
import { stopComputerTask } from "./computer.ts";
import type { ComputerSnapshot, ComputerView } from "./computer-view.ts";
// Types only: src/turns.ts reads this module's entry kinds.
import type { Turns } from "./turns.ts";

const TOOL_TEXT_LIMIT = 4000;
const COMPUTER_POLL_MS = 1500;
const SHOT_PATTERN = /shots[\\/]([\w.-]+\.png)/g;

/**
 * The bots' tool for talking to the owner (src/bots.ts). Its `text` is all the chat shows of a reply; the model's own
 * text is private notes. Replies from before the tool existed (SENT_SINCE) show their own text as they always did.
 */
export const SEND_MESSAGE = "send_message";
const SENT_SINCE = Date.parse("2026-11-03T04:05:00Z");

/** What a reply sent the owner through send_message, joined; empty when it sent nothing. */
function sentText(content: readonly { type: string; name?: string; arguments?: Record<string, unknown> }[]): string {
	return content
		.flatMap((part) => (part.type === "toolCall" && part.name === SEND_MESSAGE && typeof part.arguments?.text === "string" ? [part.arguments.text] : []))
		.join("\n\n");
}

/** Entry kind of a send_message called from inside another tool, such as a codemode script, which leaves no call of its own in the transcript. Its data is a SentMessage. */
export const SENT_MESSAGE = "cua-bot.sent-message";
/** `images` names the files send_message saved under data/sent/ (see sentImageName), which web.ts serves at /sent/<name>. */
export type SentMessage = { text: string; at: number; images?: string[] };

/** The image files send_message shows the owner, by extension, and the type web.ts serves each as. */
export const SENT_IMAGE_TYPES = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);

/**
 * The file name under data/sent/ of image `index` of a send_message call: one name per call and index, so a rerun of the
 * call after a restart overwrites its own copy. Undefined when `path` is not one of SENT_IMAGE_TYPES.
 */
export function sentImageName(conversation: number, callId: string, index: number, path: string): string | undefined {
	const ext = extname(path).toLowerCase();
	return SENT_IMAGE_TYPES.has(ext) ? `${conversation}-${callId.replace(/[^\w-]/g, "_")}-${index}${ext}` : undefined;
}

/** The names a send_message result or SENT_MESSAGE entry lists under `images`; empty when it has none. */
function sentImages(data: unknown): string[] {
	const images = (data as { images?: unknown } | null | undefined)?.images;
	return Array.isArray(images) ? images.filter((name): name is string => typeof name === "string") : [];
}

/** Entry kind of a message from another bot (message_bot in src/bots.ts, delivered by src/turns.ts); its data is a BotMessage. */
export const BOT_MESSAGE = "cua-bot.bot-message";
export type BotMessage = { from: number; name: string; text: string };

/** Entry kind of a Grok Bot message passed to the bot (src/grok.ts, delivered by src/turns.ts). The bot reads it and decides whether to tell the owner; the chat doesn't show it. */
export const GROK_MESSAGE = "cua-bot.grok-message";

/**
 * Entry kind of the owner's emoji reaction to a reply; its data is a Reaction. Taking one back is another entry with
 * `on: false`, so the newest entry for a reply and emoji wins. Each carries a user message telling the bot and starts a turn with it.
 */
export const REACTION = "cua-bot.reaction";
export type Reaction = { target: number; emoji: string; on: boolean };
const QUOTE_MAX = 80;

/**
 * Entry kind of an owner message that brought up something in memory: its first content part is the note src/turns.ts put
 * there, which the bot reads and the chat leaves out. An owner message without a note is a plain `pi.user` entry.
 */
export const OWNER_MESSAGE = "cua-bot.owner-message";

// What the owner wrote, from the content of an entry or queued input of kind `kind`: an OWNER_MESSAGE's without its note.
const ownerContent = (kind: string | undefined, content: UserInput): UserInput => (kind === OWNER_MESSAGE && typeof content !== "string" ? content.slice(1) : content);

/** Entry kind of a routine firing (src/routines.ts, delivered by src/turns.ts). Its model message is the `[routine]` text. */
export const ROUTINE_FIRING = "cua-bot.routine-firing";
/** Entry kind of the owner's decision on an approval card, as told to the bot (src/approvals.ts, delivered by src/turns.ts). Its model message is the `[approval]` text. */
export const APPROVAL_OUTCOME = "cua-bot.approval-outcome";

/** Who opened, renamed, or closed a topic (src/topics.ts): the owner in the web portal, or the bot with manage_topic. */
export type TopicBy = "owner" | "bot";
/**
 * Entry kind of a topic's outcome line in its bot's main chat, written when the topic closes (src/topics.ts). Its data is a
 * TopicClosed; its model message is the `[topic]` text the bot reads.
 */
export const TOPIC_CLOSED = "cua-bot.topic-closed";
export type TopicClosed = { topic: number; name: string; by: TopicBy; outcome: string };
/** Entry kind of a topic's rename, in the topic's own thread (src/topics.ts). Its data is a TopicRenamed; the bot doesn't read it. */
export const TOPIC_RENAMED = "cua-bot.topic-renamed";
export type TopicRenamed = { from: string; to: string; by: TopicBy; at: number };
/** Entry kind of a main-chat message copied into a topic the bot can't see it from (src/topics.ts). The bot reads it; the chat shows the original instead. */
export const TOPIC_MESSAGE = "cua-bot.topic-message";
/** Entry kind of the turn asking a topic's bot for the outcome of a topic the owner closed (delivered by src/turns.ts). The chat doesn't show it. */
export const TOPIC_CLOSE = "cua-bot.topic-close";

export type ChatTool = { id: string; name: string; args: Record<string, unknown> };
/** An image in an owner message: base64 data in a format the model takes. */
export type ChatImage = { data: string; mimeType: string };
/** What an owner message does while the bot is busy: join the current turn after the running tool round, or wait for the turn to end. */
export type WhenBusy = "steer" | "followUp";

export type ChatItem =
	| { id: number; kind: "user"; text: string; at: number; images: number }
	| { id: number; kind: "routine"; text: string; at: number }
	/** The owner's decision on an approval card, as told to the bot. The card itself shows it. */
	| { id: number; kind: "approval"; text: string; at: number }
	/** A message another bot sent this one, shown as "Message from <name>". */
	| { id: number; kind: "bot"; from: number; name: string; text: string; at: number }
	/** The owner's reaction to the reply `target`. The app folds these onto their reply instead of showing them. */
	| { id: number; kind: "reaction"; target: number; emoji: string; on: boolean; at: number }
	/** `images` are the names of the images a send_message from inside another tool sent with its text, served at /sent/<name>. */
	| { id: number; kind: "assistant"; text: string; at: number; tools: ChatTool[]; errorTitle?: string; error?: string; aborted: boolean; images?: string[] }
	/**
	 * The images a send_message call sent, from its result: the call's text is in the reply just before. They come from the
	 * result rather than the call so the chat shows them only once their files under data/sent/ exist.
	 */
	| { id: number; kind: "sent-images"; images: string[]; at: number }
	| { id: number; kind: "tool";callId: string; name: string; text: string; isError: boolean; shots: string[]; images: number }
	| { id: number; kind: "marker"; text: string }
	/** A topic's outcome line in the main chat, posted when the topic closed. */
	| ({ id: number; kind: "topic-closed"; at: number } & TopicClosed)
	/** A topic's rename, in the topic's thread. */
	| ({ id: number; kind: "topic-renamed" } & TopicRenamed);

export type ChatLive = {
	busy: boolean;
	/** What the in-flight reply has sent the owner so far, as send_message's text streams in. */
	partial: string;
	/** `child` is the conversation a running computer_use call drives the Space from, and `space` that Space's name. */
	tools: { callId: string; name: string; status: ToolSlot["status"]; output?: string; child?: number; space?: string }[];
	retry?: { at: number; error: string };
	loginRequired?: string;
	/** Owner messages still in the durable inbox when a login failure stopped the run. */
	queued?: { submissionId: number; text: string; images: ChatImage[]; whenBusy: WhenBusy }[];
};

export type ChatEvent =
	| { type: "live"; live: ChatLive }
	| { type: "items"; items: ChatItem[] }
	| { type: "computer"; computer: ComputerSnapshot };

/** A message's text parts, joined; src/turns.ts searches memory for an owner message by it. */
export function textOf(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	return content.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("");
}

function imageCount(content: string | readonly { type: string }[]): number {
	return typeof content === "string" ? 0 : content.filter((part) => part.type === "image").length;
}

// pi-ai prefixes the provider's original error with the ID of the sign-in it couldn't refresh.
function loginFailure(message?: string) {
	const match = /^OAuth refresh failed for (\S+?):\s*([\s\S]+)$/i.exec(message ?? "");
	if (!match) return undefined;
	const [, id, error] = match;
	return { provider: id === "openai" ? "OpenAI" : id === "xai" ? "xAI" : id, error };
}

// The same failure identifies waiting chats on the wire and the turns to continue after sign-in.
function waitingForLogin(live: Readonly<LiveState> | null) {
	if (live?.run || live?.runFailure?.reason !== "model_error") return undefined;
	return loginFailure(live.runFailure.detail)?.provider;
}

/** Convert one transcript entry to what the chat shows; bookkeeping entries return undefined. */
export function toChatItem(entry: EntryRecord): ChatItem | undefined {
	const id = entry.id as number;
	const message = entry.model?.[0];
	if (entry.kind === SENT_MESSAGE) {
		const data = entry.data as SentMessage;
		const images = sentImages(data);
		return { id, kind: "assistant", text: data.text, at: data.at, tools: [], aborted: false, ...(images.length === 0 ? {} : { images }) };
	}
	if (entry.kind === BOT_MESSAGE && message?.role === "user") {
		const data = (entry.data ?? {}) as Partial<BotMessage>;
		return { id, kind: "bot", from: Number(data.from), name: String(data.name ?? "A bot"), text: String(data.text ?? ""), at: message.timestamp };
	}
	if (entry.kind === REACTION) {
		const data = (entry.data ?? {}) as Partial<Reaction>;
		return { id, kind: "reaction", target: Number(data.target), emoji: String(data.emoji ?? ""), on: data.on !== false, at: message?.timestamp ?? 0 };
	}
	if (entry.kind === TOPIC_CLOSED) {
		const data = (entry.data ?? {}) as Partial<TopicClosed>;
		return {
			id,
			kind: "topic-closed",
			topic: Number(data.topic),
			name: String(data.name ?? "A topic"),
			by: data.by === "bot" ? "bot" : "owner",
			outcome: String(data.outcome ?? ""),
			at: message?.timestamp ?? 0,
		};
	}
	if (entry.kind === TOPIC_RENAMED) {
		const data = (entry.data ?? {}) as Partial<TopicRenamed>;
		return { id, kind: "topic-renamed", from: String(data.from ?? ""), to: String(data.to ?? ""), by: data.by === "bot" ? "bot" : "owner", at: Number(data.at ?? 0) };
	}
	if (entry.kind === ROUTINE_FIRING && message?.role === "user") return { id, kind: "routine", text: textOf(message.content), at: message.timestamp };
	if (entry.kind === APPROVAL_OUTCOME && message?.role === "user") return { id, kind: "approval", text: textOf(message.content), at: message.timestamp };
	if ((UserEntry.is(entry) || entry.kind === OWNER_MESSAGE) && message?.role === "user") {
		const user = message as UserMessage;
		const content = ownerContent(entry.kind, user.content);
		const text = textOf(content);
		// Firings and outcomes from before their entry kinds are plain user entries known only by their prefix. The bot
		// reads any message with that prefix as a firing or an outcome, so the chat shows it as one too.
		if (text.startsWith("[routine]")) return { id, kind: "routine", text, at: user.timestamp };
		if (text.startsWith("[approval]")) return { id, kind: "approval", text, at: user.timestamp };
		return { id, kind: "user", text, at: user.timestamp, images: imageCount(content) };
	}
	if (AssistantEntry.is(entry) && message?.role === "assistant") {
		const reply = message as AssistantMessage;
		const tools = reply.content.flatMap((part) =>
			part.type === "toolCall" && part.name !== SEND_MESSAGE ? [{ id: part.id, name: part.name, args: part.arguments as Record<string, unknown> }] : [],
		);
		const text = reply.timestamp < SENT_SINCE ? textOf(reply.content) : sentText(reply.content);
		const aborted = reply.stopReason === "aborted";
		const error = reply.stopReason === "error" ? reply.errorMessage ?? "The model returned an error." : undefined;
		const login = loginFailure(error);
		// A reply that only wrote private notes shows nothing.
		if (text === "" && tools.length === 0 && !aborted && reply.stopReason !== "error") return undefined;
		return {
			id,
			kind: "assistant",
			text,
			at: reply.timestamp,
			tools,
			aborted,
			...(login ? { errorTitle: `Error: ${login.provider} login failed`, error: login.error } : error === undefined ? {} : { error }),
		};
	}
	if (ToolResultEntry.is(entry) && message?.role === "toolResult") {
		const result = message as ToolResultMessage;
		if (result.toolName === SEND_MESSAGE) {
			const images = sentImages(result.details);
			return images.length === 0 ? undefined : { id, kind: "sent-images", images, at: result.timestamp };
		}
		const full = textOf(result.content);
		return {
			id,
			kind: "tool",
			callId: result.toolCallId,
			name: result.toolName,
			text: full.length > TOOL_TEXT_LIMIT ? `${full.slice(0, TOOL_TEXT_LIMIT)}…` : full,
			isError: result.isError,
			shots: [...new Set([...full.matchAll(SHOT_PATTERN)].map((match) => match[1] as string))],
			images: imageCount(result.content),
		};
	}
	if (CompactionEntry.is(entry)) return { id, kind: "marker", text: "Earlier messages were summarized." };
	if (ResetEntry.is(entry)) return { id, kind: "marker", text: "Started a fresh context." };
	return undefined;
}

/** The turn a reaction or its take-back starts, quoting the start of the reply it was on. */
export function reactionText(emoji: string, on: boolean, reply: string): string {
	const flat = reply.replace(/\s+/g, " ").trim();
	const quote = flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1)}…` : flat;
	return on
		? `[The owner reacted ${emoji} to your message: "${quote}". You don't need to reply. Act on it if your instructions or the message call for that; otherwise end your turn without calling ${SEND_MESSAGE}.]`
		: `[The owner took back their ${emoji} reaction to your message: "${quote}". You don't need to reply. If you acted on that reaction and it needs correcting, correct it; otherwise end your turn without calling ${SEND_MESSAGE}.]`;
}

/** Reduce the conversation's live document to what the chat shows while the bot works. */
export function toChatLive(live: Readonly<LiveState> | null): ChatLive {
	const partial = live?.generation?.message;
	return {
		busy: live?.run !== undefined,
		partial: partial === undefined ? "" : sentText(partial.content as readonly { type: string }[]),
		tools: (live?.tools ?? []).filter((slot) => slot.name !== SEND_MESSAGE).map((slot) => {
			const details = slot.details !== null && typeof slot.details === "object" && !Array.isArray(slot.details) ? slot.details : undefined;
			const child = typeof details?.conversationId === "number" ? details.conversationId : undefined;
			const space = typeof details?.space === "string" ? details.space : undefined;
			return {
				callId: slot.callId,
				name: slot.name,
				status: slot.status,
				...(slot.output === undefined ? {} : { output: slot.output.slice(-TOOL_TEXT_LIMIT) }),
				...(child === undefined ? {} : { child }),
				...(space === undefined ? {} : { space }),
			};
		}),
		...(live?.generation?.retry === undefined ? {} : { retry: { ...live.generation.retry } }),
	};
}

export type Chat = ReturnType<typeof createChat>;

/**
 * Bind the chat to one bot's conversation, or to one of its topics (src/topics.ts). Its messages and reactions reach the bot
 * through `turns`. A topic's chat passes `after`, the main-chat entry its fork starts from, so it shows only the topic's own
 * thread. Call close() on shutdown.
 */
export function createChat(deps: { harness: Harness; conversation: Conversation; context: Context; turns: Turns; computer?: ComputerView; after?: number }) {
	const { harness, conversation, context, turns, computer } = deps;
	// The oldest entry the chat shows: a fork's history also holds its parent's entries up to the fork.
	const first = deps.after === undefined ? {} : { minEntryId: (deps.after + 1) as EntryId };
	const listeners = new Set<(event: ChatEvent) => void>();
	// Listeners that show the computer pane; only they make the chat read computer snapshots.
	let computerListeners = 0;
	let lastSeen: EntryId | undefined;
	let live = toChatLive(null);
	let watching: Promise<void> | undefined;
	let stopWatch: (() => Promise<unknown>) | undefined;
	let pump = Promise.resolve();
	let poll: ReturnType<typeof setInterval> | undefined;
	let lastComputer = "";

	const emit = (event: ChatEvent) => {
		for (const listener of listeners) listener(event);
	};

	const runningComputer = (tools = live.tools) => tools.find((tool) => tool.name === "computer_use" && tool.status !== "done");

	// A whole computer_use call is one step to the bot, so a steer would wait for the whole task. Ends the call once its
	// child's action in progress returns; the bot then reads the steer and decides what to do on screen next.
	async function stopComputer(): Promise<void> {
		const child = runningComputer(toChatLive((await harness.snapshot(LiveDoc, conversation.id, context)) ?? null).tools)?.child;
		if (child !== undefined) stopComputerTask(child as ConversationId);
	}

	// Push a computer snapshot when it changed. Errors are dropped: the pane keeps its last state.
	async function pushComputer(): Promise<void> {
		if (computer === undefined || computerListeners === 0) return;
		const snapshot = await computer.snapshot(runningComputer()?.child as ConversationId | undefined).catch(() => undefined);
		if (snapshot === undefined) return;
		const text = JSON.stringify(snapshot);
		if (text === lastComputer) return;
		lastComputer = text;
		emit({ type: "computer", computer: snapshot });
	}

	// computer_use's driver steps land in a child conversation, so poll while it runs and refresh once when it stops.
	function trackComputer(): void {
		const driving = runningComputer() !== undefined;
		if (driving && poll === undefined) poll = setInterval(() => void pushComputer(), COMPUTER_POLL_MS);
		if (!driving && poll !== undefined) {
			clearInterval(poll);
			poll = undefined;
		} else if (!driving) return; // ordinary chat tokens don't change the computer pane
		void pushComputer();
	}

	// The items of the entries after `after` (all of them when undefined), oldest first, and the newest entry's id.
	// The query's minEntryId is inclusive.
	async function itemsAfter(after: EntryId | undefined, ctx: Context): Promise<{ items: ChatItem[]; last: EntryId | undefined }> {
		const items: ChatItem[] = [];
		let last = after;
		let cursor: Cursor | undefined;
		do {
			const page = await conversation.entries({ order: "ascending", ...(after === undefined ? first : { minEntryId: (after + 1) as EntryId }) }, 200, cursor, ctx);
			for (const entry of page.items) {
				last = entry.id;
				const item = toChatItem(entry);
				if (item !== undefined) items.push(item);
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return { items, last };
	}

	const newestEntry = async () => (await conversation.entries({ order: "descending" }, 1, undefined, context)).items[0]?.id;

	// Entries newer than lastSeen, oldest first.
	async function newEntries(ctx: Context): Promise<ChatItem[]> {
		const { items, last } = await itemsAfter(lastSeen, ctx);
		lastSeen = last;
		return items;
	}

	// Withdraws the change a new reaction undoes, if it is still queued behind a turn: the two cancel out. Returns its submission, or undefined when none is left to withdraw.
	async function withdrawOpposite({ target, emoji, on }: Reaction) {
		const queued = (await harness.snapshot(InboxDoc, conversation.id, context))?.items.find((item) => {
			if (item.mode === "write" || item.entry?.kind !== REACTION) return false;
			const data = item.entry.data as Reaction;
			return data.target === target && data.emoji === emoji && data.on !== on;
		});
		if (queued === undefined || (await harness.abortSubmission(queued.id, context, conversation.id)) !== "aborted") return undefined;
		return queued.id as number;
	}

	// Sends the entries after lastSeen. Serialized so overlapping callbacks never emit entries twice or out of order.
	const pumpEntries = (ctx: Context) =>
		(pump = pump.then(async () => {
			const items = await newEntries(ctx);
			if (items.length > 0) emit({ type: "items", items });
		}));

	// A failed turn leaves later inputs in the inbox. Rebuild their bubbles even if the sender closed the tab.
	async function chatState(state: Readonly<LiveState>, ctx: Context): Promise<ChatLive> {
		const next = toChatLive(state);
		const loginRequired = waitingForLogin(state);
		if (!loginRequired) return next;
		const inbox = await harness.snapshot(InboxDoc, conversation.id, ctx);
		const queued = (inbox?.items ?? []).flatMap((item) => {
			if (item.mode === "write" || (item.entry !== undefined && item.entry.kind !== OWNER_MESSAGE)) return [];
			const content = ownerContent(item.entry?.kind, item.content);
			const images = typeof content === "string" ? [] : content.filter((part) => part.type === "image");
			return [{ submissionId: Number(item.id), text: textOf(content), images, whenBusy: item.mode }];
		});
		return { ...next, loginRequired, queued };
	}

	async function startWatch(): Promise<void> {
		lastSeen = await newestEntry();
		// Entries written outside a run, such as a topic's rename or outcome line (src/topics.ts), change no live state, so
		// the transcript itself is watched too. Its window is kept to the newest entry: only the news matters here.
		const transcript = await conversation.watch(context, { min: 1, max: 2 });
		transcript.start(async (call, ctx) => {
			if (call.kind === "value") await pumpEntries(ctx);
		});
		const watch = await harness.watchDoc(LiveDoc, conversation.id, context);
		if (watch === undefined) {
			stopWatch = () => transcript.stop();
			return;
		}
		live = await chatState(watch.value, context);
		stopWatch = () => Promise.all([watch.stop(), transcript.stop()]);
		// A failed call is skipped: the next value follows once the doc recovers.
		watch.start(async (call, ctx) => {
			if (call.kind !== "value") return;
			live = await chatState(call.value, ctx);
			pumpEntries(ctx);
			pump = pump.then(() => {
				emit({ type: "live", live });
				trackComputer();
			});
			await pump;
		});
	}

	return {
		/** The conversation's id: the bot's, or the topic's. */
		id: Number(conversation.id),
		/** At startup after sign-in, continue the saved context and inbox without resubmitting any text. */
		async resumeAfterLogin() {
			await conversation.commit(async (tx) => {
				if (waitingForLogin(await tx.doc(LiveDoc, conversation.id))) await conversation.admit(tx, { type: "continue" });
			}, context);
		},
		/** A page of past messages, oldest first. Pass the returned `before` to get the page before it. */
		async history(limit: number, before?: Cursor) {
			const page = await conversation.entries({ order: "descending", ...first }, limit, before, context);
			const items = page.items.flatMap((entry) => toChatItem(entry) ?? []).reverse();
			return { items, before: page.next ?? null };
		},
		/**
		 * Submit an owner message, with any pasted images after its text. `whenBusy` says what it does if the bot is busy.
		 * Does not wait for the answer.
		 */
		async send(text: string, images: readonly ChatImage[] = [], whenBusy: WhenBusy = "steer") {
			const content: UserInput =
				images.length === 0
					? text
					: [...(text === "" ? [] : [{ type: "text" as const, text }]), ...images.map((image) => ({ type: "image" as const, ...image }))];
			const submission = await turns.deliver(conversation, { kind: "owner", content, whenBusy }, harness, context);
			if (whenBusy === "steer") await stopComputer();
			return { submissionId: submission.id as number };
		},
		/**
		 * Submit an owner message with the Harness's default busy behavior, wait for its turn, and return what the bot sent
		 * the owner from then on, or `(unanswered: <reason>)` when the turn does not finish. Used by POST /say.
		 */
		async say(text: string): Promise<string> {
			const before = await newestEntry();
			const settled = await (await turns.deliver(conversation, { kind: "owner", content: text }, harness, context)).wait(context);
			if (settled.status !== "done" || settled.type !== "input") return `(unanswered: ${settled.reason ?? "unknown"})`;
			const { items } = await itemsAfter(before, context);
			return items.flatMap((item) => (item.kind === "assistant" && item.text !== "" ? [item.text] : [])).join("\n\n");
		},
		/** Image `index` of the owner's message `entryId`, or undefined when there is no such image. */
		async image(entryId: number, index: number): Promise<ChatImage | undefined> {
			const id = entryId as EntryId;
			const message = (await conversation.entries({ order: "ascending", minEntryId: id, maxEntryId: id }, 1, undefined, context)).items[0]?.model?.[0];
			if (message?.role !== "user" || typeof message.content === "string") return undefined;
			const image = message.content.filter((part) => part.type === "image")[index];
			return image === undefined ? undefined : { data: image.data, mimeType: image.mimeType };
		},
		/**
		 * Record the owner's reaction to the reply entry `target`, or take it back with `on: false`. Either starts a turn,
		 * or queues behind the current one when the bot is busy. A change that undoes one still queued withdraws it instead,
		 * so the bot sees neither. Returns undefined when `target` is not a reply with text in this chat.
		 */
		async react(target: number, emoji: string, on: boolean) {
			const id = target as EntryId;
			const entry = (await conversation.entries({ order: "ascending", minEntryId: id, maxEntryId: id }, 1, undefined, context)).items[0];
			const reply = entry === undefined ? undefined : toChatItem(entry);
			if (reply?.kind !== "assistant" || reply.text.trim() === "") return undefined;
			const reaction: Reaction = { target, emoji, on };
			const withdrawn = await withdrawOpposite(reaction);
			if (withdrawn !== undefined) return { submissionId: withdrawn };
			const submission = await turns.deliver(conversation, { kind: "reaction", reaction, reply: reply.text }, harness, context);
			return { submissionId: submission.id as number };
		},
		/** Stop the current turn and drop queued messages and reactions. Routines keep their schedules. */
		async stop() {
			await conversation.abort(context);
		},
		get live() {
			return live;
		},
		/** The computer pane's current state, or undefined when the bot has no computer view. */
		computer: () => computer?.snapshot(runningComputer()?.child as ConversationId | undefined),
		/** Receive live events until the returned function is called. `computer: false` skips computer pane snapshots. */
		subscribe(listener: (event: ChatEvent) => void, options: { computer?: boolean } = {}) {
			const wantsComputer = options.computer !== false;
			listeners.add(listener);
			if (wantsComputer) computerListeners++;
			watching ??= startWatch();
			return () => {
				if (listeners.delete(listener) && wantsComputer) computerListeners--;
			};
		},
		/** Resolves once live updates are flowing; used by tests. */
		ready: () => (watching ??= startWatch()),
		async close() {
			if (poll !== undefined) clearInterval(poll);
			listeners.clear();
			await stopWatch?.();
		},
	};
}
