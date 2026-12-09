// Hands what Grok Bot's bots tell the owner to the owner's bots here, which decide whether the owner needs to hear it.
// Grok Bot's desktop app saves each chat's latest messages (up to 200) as JSON in its data folder, so nothing is asked of
// Grok and nothing here listens to the network. The format is the app's own and undocumented: anything unexpected in it
// throws, and main.ts tells the owner.
// main.ts builds one with createGrok() when CUABOT_GROK_DIR is set, calls start(), and calls stop() on shutdown.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { BotLookup } from "./bots.ts";
import type { Reader, Turns } from "./turns.ts";

const ROSTER = ".roster.last-roster";

/** `since` is when forwarding was first turned on; earlier messages stay in Grok. `seen` is each Grok chat's last forwarded message number. */
type Saved = { since: number; seen: { [chat: string]: number } };

type Row = { id: string; name: string; isGroup?: boolean };
type Entry = { kind: string; role?: string; content?: string; fromAgent?: unknown; requestId?: string; seq?: number; timestampMs?: number; message?: { type: string; content?: string } };

// The app names a file after what it holds: the key in base32, lower case, unpadded.
function keyOf(file: string): string {
	let bits = "";
	for (const letter of file.replace(/\.blob$/, "")) bits += "abcdefghijklmnopqrstuvwxyz234567".indexOf(letter).toString(2).padStart(5, "0");
	return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2))).toString();
}

// The list `field` of the value saved at `path`.
async function readList<T>(path: string, field: string): Promise<T[]> {
	const saved = JSON.parse(await readFile(path, "utf8")) as { value?: { [field: string]: unknown } };
	const list = saved.value?.[field];
	if (!Array.isArray(list)) throw new Error(`Grok Bot's ${path} has no ${field}`);
	return list;
}

/**
 * `dir` is the Grok Bot app's data folder, and `file` remembers what was forwarded. A Grok bot's messages go to the bot
 * here with its name, else to the main bot; group chats are left out. `onError` is told once when reading keeps failing,
 * and again only after it has worked in between. `now` and `everyMs` are for tests.
 */
export function createGrok(deps: {
	dir: string;
	file: string;
	bots: Pick<BotLookup, "list" | "conversation">;
	turns: Pick<Turns, "deliver">;
	read: Reader;
	context: Context;
	log: (...parts: unknown[]) => void;
	onError: (error: unknown) => void;
	now?: () => number;
	everyMs?: number;
}) {
	const { file, bots, turns, read, context, log } = deps;
	const dir = join(deps.dir, "sand-client-persistence");
	const saved: Saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Saved) : { since: (deps.now ?? Date.now)(), seen: {} };
	const save = () => {
		writeFileSync(`${file}.tmp`, JSON.stringify(saved, null, "\t"), "utf8");
		renameSync(`${file}.tmp`, file);
	};
	save();

	async function forward(row: Row, entries: Entry[]): Promise<void> {
		for (const { kind, seq, timestampMs, message, requestId } of entries) {
			if (kind !== "send-message") continue;
			if (seq === undefined || timestampMs === undefined || message === undefined) throw new Error(`a Grok Bot message in ${row.name} has no seq, timestampMs or message`);
			if (timestampMs < saved.since || seq <= (saved.seen[row.id] ?? 0)) continue;
			const list = await bots.list(context);
			const bot = list.find((b) => b.name.toLowerCase() === row.name.toLowerCase()) ?? list.find((b) => b.main);
			const to = await bots.conversation(bot?.id, context);
			if (to === undefined) throw new Error(`${bot?.name} has no chat`);
			const asked = entries.find((entry) => entry.role === "user" && entry.fromAgent === undefined && entry.requestId === requestId);
			const text = message.type === "text" && message.content !== undefined ? message.content : `(a ${message.type} card, as data) ${JSON.stringify(message)}`;
			await turns.deliver(to, { kind: "grok", from: row.name, text, at: timestampMs, id: `${row.id}:${seq}`, ...(asked?.content === undefined ? {} : { answers: asked.content }) }, read, context);
			log(`grok: ${row.name}'s message ${seq} went to ${bot?.name}`);
			saved.seen[row.id] = seq;
			save();
		}
	}

	let stopped: AbortController | undefined;
	let running: Promise<void> | undefined;
	const grok = {
		/** Forwards every message that is new in the files. Throws when they can't be read. */
		async poll(): Promise<void> {
			const files = new Map((await readdir(dir)).filter((name) => name.endsWith(".blob")).map((name) => [keyOf(name), join(dir, name)]));
			const rosters = [...files].filter(([key]) => key.endsWith(ROSTER));
			if (rosters.length === 0) throw new Error(`no Grok Bot chats in ${dir}`);
			for (const [key, path] of rosters) {
				for (const row of await readList<Row>(path, "rows")) {
					const chat = files.get(`${key.slice(0, -ROSTER.length)}.transcript.replicas.${row.id}`);
					if (chat === undefined || row.isGroup === true) continue;
					await forward(row, await readList<Entry>(chat, "entries"));
				}
			}
		},

		/** Polls until stop(). */
		start(): void {
			const { signal } = (stopped = new AbortController());
			running = (async () => {
				let failures = 0;
				while (!signal.aborted) {
					try {
						await grok.poll();
						failures = 0;
					} catch (error) {
						// The app may be replacing a file just then, so only a second failure in a row counts.
						failures += 1;
						if (failures === 2) deps.onError(error);
					}
					await sleep(deps.everyMs ?? 5000, undefined, { signal }).catch(() => {});
				}
			})();
		},

		/** Stops polling, once a message being forwarded has been. */
		async stop(): Promise<void> {
			stopped?.abort();
			await running;
		},
	};
	return grok;
}
