// Grok Bot's messages reaching the owner's bots (src/grok.ts): from files laid out as its desktop app saves them, to what
// each bot reads, what its chat shows, and what the owner is sent. Harness on MemoryStorage, faux model.
// Run from the repo root:  node --test test/grok.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, type Submission } from "@earendil-works/pi-durable";
import { botLookup, createBots, createBotsExtension } from "../src/bots.ts";
import { SEND_MESSAGE, textOf } from "../src/chat.ts";
import { createGrok } from "../src/grok.ts";
import { createMemory } from "../src/memory.ts";
import { bindRoutines } from "../src/routines.ts";
import { createTurns } from "../src/turns.ts";

const context = BACKGROUND_CONTEXT;
const MODEL = { provider: "faux", modelId: "faux-1" };
const START = Date.parse("2026-12-07T19:00:00Z");
const quiet = fauxAssistantMessage([fauxText("Already told them.")]);

// The app's file names: Python's base64.b32encode of sand.client.slice.account.a.roster.last-roster and of
// sand.client.slice.account.a.transcript.replicas.<id>, in lower case without padding.
const ROSTER = "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufzqs44tpon2gk4ronrqxg5bnojxxg5dfoi.blob";
const CHATS = {
	g1: "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufzqs45dsmfxhgy3snfyhiltsmvygy2ldmfzs4zzr.blob",
	g2: "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufzqs45dsmfxhgy3snfyhiltsmvygy2ldmfzs4zzs.blob",
	g3: "onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufzqs45dsmfxhgy3snfyhiltsmvygy2ldmfzs4zzt.blob",
};

const says = (seq: number, content: string, more: object = {}) => ({ kind: "send-message", id: `t${seq}`, message: { type: "text", content }, timestampMs: START + seq * 1000, requestId: `r${seq}`, seq, ...more });

// cua-bot with its main bot and Job Search, and a Grok Bot data folder. `answer` is what the model does with a turn.
async function open(answer: (text: string) => ReturnType<typeof fauxAssistantMessage> = () => quiet) {
	const temp = await mkdtemp(join(tmpdir(), "cua-bot-grok-"));
	const dir = join(temp, "Grok Bot");
	const saved = join(dir, "sand-client-persistence");
	await mkdir(saved, { recursive: true });
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const step: FauxResponseStep = (request) => {
		faux.appendResponses([step]);
		const last = request.messages.at(-1) as Message;
		return last.role === "user" ? answer(textOf(last.content)) : quiet;
	};
	faux.setResponses([step]);
	const turns = createTurns(async () => undefined);
	const registry = createRegistry();
	const botsDir = join(temp, "bots");
	registry.install(createBotsExtension({ agent: () => ({ model: MODEL }), turns, dir: botsDir }));
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const root = await harness.root(context, { agent: { model: MODEL } });
	const lookup = botLookup(harness, root, botsDir);
	bindRoutines({ harness, bots: lookup, turns, onError: (error) => assert.fail(String(error)) });
	harness.resume();
	const sent: [string, string][] = [];
	const bots = await createBots({ harness, lookup, context, agent: () => ({ model: MODEL }), memory: createMemory({ dir: join(temp, "memory"), botsDir }), onError: (error) => assert.fail(String(error)), sent: (bot, text) => sent.push([bot.name, text]), turns });
	const jobs = await bots.create({ name: "Job Search", instructions: "" });
	const main = bots.list().find((bot) => bot.main)!;

	const errors: string[] = [];
	let submissions: Submission[] = [];
	let delivered = 0;
	const make = (now = START) =>
		createGrok({
			dir,
			file: join(temp, "grok.json"),
			bots: lookup,
			turns: {
				deliver: async (...args) => {
					const submission = await turns.deliver(...args);
					submissions.push(submission);
					delivered += 1;
					return submission;
				},
			},
			read: harness,
			context,
			log: () => {},
			onError: (error) => errors.push(String(error)),
			now: () => now,
			everyMs: 10,
		});
	let grok = make();
	return {
		sent,
		errors,
		jobs: jobs.id,
		main: main.id,
		saved,
		get grok() {
			return grok;
		},
		/** How many turns were started. */
		get delivered() {
			return delivered;
		},
		/** A new forwarder on the same files, as after cua-bot restarts an hour later. */
		restart: () => (grok = make(START + 3_600_000)),
		write: (file: string, value: unknown) => writeFile(join(saved, file), typeof value === "string" ? value : JSON.stringify({ schemaVersion: 1, value })),
		roster: (rows: unknown) => writeFile(join(saved, ROSTER), JSON.stringify({ schemaVersion: 4, value: { rows } })),
		/** Checks the files once and waits for the turns that started. */
		async poll() {
			await grok.poll();
			for (const submission of submissions) await submission.wait(context);
			submissions = [];
		},
		/** The [grok] turns in a bot's chat, as the bot reads them. */
		async heard(bot: number) {
			const conversation = (await lookup.conversation(bot, context))!;
			const entries = (await conversation.entries({ order: "ascending" }, 500, undefined, context)).items;
			return entries.flatMap((entry) => {
				const message = entry.model?.[0];
				const text = message?.role === "user" ? textOf(message.content) : "";
				return text.startsWith("[grok]") ? [text] : [];
			});
		},
		shown: async (bot: number) => (await (await bots.chat(bot))!.history(50)).items,
		async close() {
			await grok.stop();
			await bots.close();
			await harness.close(context);
			await rm(temp, { recursive: true, force: true });
		},
	};
}

const ROWS = [
	{ id: "g1", name: "job search", isGroup: false },
	{ id: "g2", name: "Grok", isGroup: false },
	{ id: "g3", name: "Job Panel", isGroup: true },
];

test("a Grok message goes to the bot of the same name, which alone decides whether the owner hears of it", { timeout: 20_000 }, async () => {
	const bot = await open((text) => (text.includes("Meta") ? fauxAssistantMessage([fauxToolCall(SEND_MESSAGE, { text: "Meta has a TPM internship." })], { stopReason: "toolUse" }) : quiet));
	try {
		await bot.roster(ROWS);
		await bot.write(CHATS.g1, { entries: [says(1, "Nothing new at Apple."), says(2, "A Meta TPM internship opened.")] });
		await bot.poll();

		const heard = await bot.heard(bot.jobs);
		assert.equal(heard.length, 2);
		assert.match(heard[0]!, /^\[grok\] job search,/);
		assert.match(heard[0]!, /Nothing new at Apple\.$/);
		assert.match(heard[1]!, /A Meta TPM internship opened\.$/);
		assert.deepEqual(await bot.heard(bot.main), []);
		assert.deepEqual(bot.sent, [["Job Search", "Meta has a TPM internship."]], "one notification: the bot's own message about the new one");
		const shown = await bot.shown(bot.jobs);
		assert.deepEqual(
			shown.map((item) => (item.kind === "assistant" ? item.text : item.kind)),
			["Meta has a TPM internship."],
			"the chat shows the bot's message and neither of Grok's",
		);
	} finally {
		await bot.close();
	}
});

test("a Grok bot with no namesake goes to the main bot, and a group chat to none", { timeout: 20_000 }, async () => {
	const bot = await open();
	try {
		await bot.roster(ROWS);
		await bot.write(CHATS.g2, { entries: [says(1, "LinkedIn emailed you.")] });
		await bot.write(CHATS.g3, { entries: [says(1, "Panel talk.")] });
		await bot.poll();
		const heard = await bot.heard(bot.main);
		assert.equal(heard.length, 1);
		assert.match(heard[0]!, /LinkedIn emailed you\.$/);
		assert.deepEqual(await bot.heard(bot.jobs), []);
	} finally {
		await bot.close();
	}
});

test("each message is forwarded once, across polls and restarts, and none from before forwarding was turned on", { timeout: 20_000 }, async () => {
	const bot = await open();
	try {
		await bot.roster(ROWS);
		const old = says(1, "Old.", { timestampMs: START - 1 });
		const first = says(2, "First.", { timestampMs: START });
		await bot.write(CHATS.g1, { entries: [old, first] });
		await bot.poll();
		await bot.write(CHATS.g1, { entries: [old, first, says(3, "Second.")] });
		await bot.poll();
		bot.restart();
		await bot.poll();
		// Sent while cua-bot was down, from a Grok bot it has not heard from before.
		await bot.write(CHATS.g2, { entries: [says(1, "Third.")] });
		bot.restart();
		await bot.poll();
		assert.deepEqual((await bot.heard(bot.jobs)).map((text) => text.split("\n").at(-1)), ["First.", "Second."]);
		assert.deepEqual((await bot.heard(bot.main)).map((text) => text.split("\n").at(-1)), ["Third."]);
		assert.equal(bot.delivered, 3);
	} finally {
		await bot.close();
	}
});

test("only what a Grok bot sent the owner is forwarded, cards included, with the owner's message it answers", { timeout: 20_000 }, async () => {
	const bot = await open();
	try {
		await bot.roster(ROWS);
		const asked = { kind: "message", id: "t1u", role: "user", content: "Any TPM roles?", timestampMs: START, requestId: "r2", seq: 1 };
		const handedOver = { kind: "message", id: "t3u", role: "user", content: "From the Grok bot.", timestampMs: START, requestId: "r4", seq: 2, fromAgent: { id: "g2", name: "Grok" } };
		const outbound = { kind: "message", id: "t3a", role: "assistant", content: "Told the Grok bot.", timestampMs: START, requestId: "r4", seq: 3 };
		const card = says(5, "", { message: { type: "widget", widget: { prompt: "Apply to Microsoft?", options: [{ label: "Yes" }] } } });
		await bot.write(CHATS.g1, { entries: [asked, says(2, "One at Meta."), handedOver, outbound, says(4, "Skip Sandia."), card] });
		await bot.poll();
		const [answer, unasked, widget, ...rest] = await bot.heard(bot.jobs);
		assert.deepEqual(rest, []);
		assert.match(answer!, /Any TPM roles\?[\s\S]*One at Meta\.$/);
		assert.doesNotMatch(unasked!, /From the Grok bot|Told the Grok bot|Any TPM roles/);
		assert.match(unasked!, /Skip Sandia\.$/);
		assert.match(widget!, /Apply to Microsoft\?/);
	} finally {
		await bot.close();
	}
});

test("files it can't read are reported once until they can be read again", { timeout: 20_000 }, async () => {
	const bot = await open();
	const until = async (done: () => boolean | Promise<boolean>) => {
		const deadline = Date.now() + 5000;
		while (!(await done())) {
			assert.ok(Date.now() < deadline, "timed out");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};
	try {
		bot.grok.start();
		await until(() => bot.errors.length > 0);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(bot.errors.length, 1, "no Grok Bot chats in the folder");

		await bot.roster(ROWS);
		await bot.write(CHATS.g1, { entries: [says(1, "Back.")] });
		await until(async () => (await bot.heard(bot.jobs)).length === 1);
		await bot.write(CHATS.g1, { messages: [] });
		await until(() => bot.errors.length > 1);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(bot.errors.length, 2, "a changed format");
	} finally {
		await bot.close();
	}
});

for (const [what, value] of [
	["a roster without rows", { roster: "gone" }],
	["a message without its number", [{ ...says(1, "Hi."), seq: undefined }]],
	["a message without its time", [{ ...says(1, "Hi."), timestampMs: undefined }]],
	["a message without its content", [{ ...says(1, "Hi."), message: undefined }]],
] as const) {
	test(`${what} is an error, not a message missed in silence`, { timeout: 20_000 }, async () => {
		const bot = await open();
		try {
			if (Array.isArray(value)) {
				await bot.roster(ROWS);
				await bot.write(CHATS.g1, { entries: value });
			} else await bot.write(ROSTER, value);
			await assert.rejects(bot.grok.poll());
		} finally {
			await bot.close();
		}
	});
}

test("one failed check alone is not reported", { timeout: 20_000 }, async () => {
	const bot = await open();
	try {
		await bot.roster(ROWS);
		let failures = 0;
		const { grok } = bot;
		const poll = grok.poll;
		grok.poll = async () => {
			if (failures++ === 0) throw new Error("busy");
			await poll();
		};
		grok.start();
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.ok(failures > 2);
		assert.deepEqual(bot.errors, []);
	} finally {
		await bot.close();
	}
});
