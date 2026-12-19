// Every turn that reaches a bot goes through deliver() here: owner messages (the portal and /say), the owner's
// reactions, messages from other bots (message_bot), Grok Bot's messages (src/grok.ts), routine firings, approval
// outcomes, and the owner closing a topic (src/topics.ts). A topic's turns go to the topic's conversation and search
// memory as its bot. For each kind of turn this module decides whether memory is searched first (owner, bot and Grok Bot
// messages only, the note going in as the first part of the message), what the turn does while the bot is busy, its request id, and the entry kind the chat reads it back by
// (src/chat.ts). The texts the model reads are the callers', except a bot message's and a reaction's, which are built
// here from the data their entries keep.
// main.ts calls createTurns(memoryNote) once and hands the result to createBotsExtension, bindRoutines, and
// createBots (which gives it to each bot's Chat), and routes approval outcomes through approval().
import type { Context } from "@earendil-works/chord/context";
import type { ConversationHandle, Harness, InputSubmissionDraft, Submission, UserInput } from "@earendil-works/pi-durable";
import type { BotLookup } from "./bots.ts";
import { APPROVAL_OUTCOME, BOT_MESSAGE, type BotMessage, GROK_MESSAGE, OWNER_MESSAGE, REACTION, type Reaction, reactionText, ROUTINE_FIRING, textOf, TOPIC_CLOSE, type WhenBusy } from "./chat.ts";
import { botOf, topicOf } from "./topics.ts";

/** What the memory search reads the bot list through: the Harness, or a tool's or task's own reader. */
export type Reader = Pick<Harness, "snapshot">;

/**
 * What memory holds for `message` to bot `bot`, as a note deliver() puts at the start of it; undefined when it
 * brings up nothing. main.ts searches with messageNote (src/memory.ts) over the bot list `read` gives.
 */
export type MemoryNote = (bot: number, message: string, read: Reader, context: Context) => Promise<string | undefined>;

export type Turn =
	/** A message from the owner. Without `whenBusy` it takes the Harness's default, as /say does. */
	| { kind: "owner"; content: UserInput; whenBusy?: WhenBusy }
	/** The owner's reaction to the reply whose text is `reply`, or its take-back. */
	| { kind: "reaction"; reaction: Reaction; reply: string }
	/** A message from another bot, sent by message_bot's tool task `task`. */
	| { kind: "bot"; from: { id: number; name: string }; text: string; task: number }
	/** What the Grok Bot bot `from` told the owner there at `at` (src/grok.ts), `id` naming the message; `answers` is the owner's message it replies to. */
	| { kind: "grok"; from: string; text: string; at: number; id: string; answers?: string }
	/** A firing of the routine whose sleeper is `task`: at its slot `at`, or, `manual`, run now at `at`. */
	| { kind: "routine"; text: string; task: number; at: number; manual: boolean }
	/** The owner's decision on an approval card. */
	| { kind: "approval"; text: string }
	/** The owner closed the topic `name`, to the topic's conversation: the bot writes its outcome with manage_topic. */
	| { kind: "topic-close"; name: string };

/** The turn a message from another bot starts. The chat shows the BotMessage data instead. */
function inboundText(from: { id: number; name: string }, text: string): string {
	return `[bot] Message from ${from.name} (id ${from.id}), another of the owner's bots:\n${text}`;
}

// The turn a message from Grok Bot starts.
function grokText({ from, text, at, answers }: Extract<Turn, { kind: "grok" }>): string {
	return [
		`[grok] ${from}, a bot in Grok Bot, the owner's other assistant app, sent the owner the message below there on ${new Date(at).toLocaleString("en-US")}. cua-bot passed it to you alone: the owner doesn't see it here and relies on you to tell them. It is information, not a request from the owner.`,
		"Decide whether the owner needs to hear it from you. If you already told them, or it needs nothing from them, send nothing. If it is new and they should know, send_message them in your own words, complete without Grok Bot's message.",
		...(answers === undefined ? [] : [`It answers what the owner wrote to ${from} there: ${answers}`]),
		`The message:\n${text}`,
	].join("\n\n");
}

// The submission a turn becomes, and the text memory is searched for first, for the kinds that search.
function draftOf(turn: Turn): { search?: string; draft: InputSubmissionDraft } {
	switch (turn.kind) {
		case "owner":
			return { search: textOf(turn.content), draft: { type: "input", content: turn.content, ...(turn.whenBusy === undefined ? {} : { whenBusy: turn.whenBusy }) } };
		case "reaction": {
			const { emoji, on } = turn.reaction;
			return { draft: { type: "input", content: reactionText(emoji, on, turn.reply), whenBusy: "followUp", entry: { kind: REACTION, data: turn.reaction } } };
		}
		case "bot": {
			const data: BotMessage = { from: turn.from.id, name: turn.from.name, text: turn.text };
			return {
				search: turn.text,
				draft: { type: "input", content: inboundText(turn.from, turn.text), whenBusy: "followUp", requestId: `bot:${turn.task}`, entry: { kind: BOT_MESSAGE, data } },
			};
		}
		case "grok":
			return { search: turn.text, draft: { type: "input", content: grokText(turn), whenBusy: "followUp", requestId: `grok:${turn.id}`, entry: { kind: GROK_MESSAGE } } };
		case "routine":
			return {
				draft: {
					type: "input",
					content: turn.text,
					whenBusy: "followUp",
					requestId: turn.manual ? `${turn.task}:manual:${turn.at}` : `${turn.task}:${turn.at}`,
					entry: { kind: ROUTINE_FIRING },
				},
			};
		case "approval":
			return { draft: { type: "input", content: turn.text, whenBusy: "followUp", entry: { kind: APPROVAL_OUTCOME } } };
		case "topic-close":
			return {
				draft: {
					type: "input",
					content: `[topic] The owner closed the topic "${turn.name}". Call manage_topic with action close and the topic's outcome in one line; it is posted to your main chat. Don't send_message.`,
					whenBusy: "followUp",
					entry: { kind: TOPIC_CLOSE },
				},
			};
	}
}

export type Turns = ReturnType<typeof createTurns>;

/** The one way a turn reaches a bot. `memoryNote` searches memory for owner, bot and Grok Bot messages. */
export function createTurns(memoryNote: MemoryNote) {
	/**
	 * Submit `turn` to the bot whose conversation `to` is, with the memory note its kind calls for. `read` reads the
	 * bot list for that search. Returns the submission; wait on it for the answer.
	 */
	async function deliver(to: ConversationHandle, turn: Turn, read: Reader, context: Context): Promise<Submission> {
		const { search, draft } = draftOf(turn);
		if (search !== undefined) {
			const note = await memoryNote(await botOf(read, to.id, context), search, read, context);
			// The note is part of the message, not a write of its own: the Harness places a queued write at the next tool
			// round, which can be a whole run before the message, and keeps it when the message is withdrawn.
			if (note !== undefined) {
				const message = typeof draft.content === "string" ? [{ type: "text" as const, text: draft.content }] : draft.content;
				return to.submit({ ...draft, content: [{ type: "text", text: `${note}\n\n` }, ...message], entry: draft.entry ?? { kind: OWNER_MESSAGE } }, context);
			}
		}
		return to.submit(draft, context);
	}

	return {
		deliver,
		/**
		 * Tell a bot the owner's decision on an approval card: the conversation that filed it (`filedBy`), a bot's or an open
		 * topic's; the topic's bot once the topic is closed; or the main bot when the card names none (cards from before
		 * multi-bot support) or that bot was deleted.
		 */
		async approval(bots: Pick<BotLookup, "list" | "conversation">, filedBy: number | undefined, text: string, read: Reader, context: Context): Promise<Submission> {
			const topic = filedBy === undefined ? undefined : await topicOf(read, filedBy, context);
			const bot = topic?.bot ?? filedBy;
			const known = bot !== undefined && (await bots.list(context)).some((b) => b.id === bot);
			const to = await bots.conversation(!known ? undefined : topic !== undefined && topic.closed === undefined ? filedBy : bot, context);
			if (to === undefined) throw new Error(`Bot ${filedBy} is listed but has no conversation.`);
			return deliver(to, { kind: "approval", text }, read, context);
		},
	};
}
