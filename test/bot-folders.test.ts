// A bot's record and its folder change together: routine syncs and edits, other bots' changes, and the routines file
// watch, each forced into the moment between a rename's record commit and its folder move, or held across it.
// Run from the repo root:  node --test test/bot-folders.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { type BotLookup, botLookup, createBots, createBotsExtension } from "../src/bots.ts";
import { createMemory } from "../src/memory.ts";
import { addRoutine, bindRoutines, createRoutinesExtension, deleteRoutine, listRoutineViews, syncRoutines, updateRoutine } from "../src/routines.ts";
import { createTurns } from "../src/turns.ts";

const context = BACKGROUND_CONTEXT;
const MODEL = { provider: "faux", modelId: "faux-1" };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Polls until `done`; false when it isn't within `ms`.
async function within(ms: number, done: () => boolean): Promise<boolean> {
	for (const end = Date.now() + ms; !done(); await sleep(10)) if (Date.now() > end) return false;
	return true;
}

// Scout, with a routine, a work log and a fact of its own. `onCommit` runs once, right after the next record commit of
// createBots and before it touches a folder; `onList` runs once, after the routines next list the bots and before they
// touch a file.
async function open() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const reply: FauxResponseStep = () => {
		faux.appendResponses([reply]);
		return fauxAssistantMessage([fauxText("ok")]);
	};
	faux.setResponses([reply]);
	const temp = await mkdtemp(join(tmpdir(), "cua-bot-folders-"));
	const dir = join(temp, "bots");
	const turns = createTurns(async () => undefined);
	const registry = createRegistry();
	registry.install(createBotsExtension({ agent: () => ({ model: MODEL }), turns, dir }));
	registry.install(createRoutinesExtension());
	const clock = { now: 1_700_000_000_000 };
	const timers = new Set<{ at: number; run: () => void }>();
	const setTimer = (run: () => void, ms: number) => {
		const timer = { at: clock.now + ms, run };
		timers.add(timer);
		return () => void timers.delete(timer);
	};
	const harness = await Harness.open(new MemoryStorage(), { models, registry, now: () => clock.now, setTimer }, context);
	const root = await harness.root(context, { agent: { model: MODEL } });

	let onCommit: (() => Promise<void>) | undefined;
	const commit: Harness["commit"] = async (run, ctx) => {
		const result = await harness.commit(run, ctx);
		const hook = onCommit;
		onCommit = undefined;
		await hook?.();
		return result;
	};
	const hooked = new Proxy(harness, {
		get(target, key) {
			if (key === "commit") return commit;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const lookup = botLookup(harness, root, dir);
	let onList: (() => Promise<void>) | undefined;
	const list: BotLookup["list"] = async (ctx) => {
		const bots = await lookup.list(ctx);
		const hook = onList;
		onList = undefined;
		await hook?.();
		return bots;
	};
	const errors: unknown[] = [];
	bindRoutines({ harness, bots: { ...lookup, list }, turns, now: () => clock.now, onError: (error) => errors.push(error) });
	harness.resume();
	const memory = createMemory({ dir: join(temp, "memory"), botsDir: dir });
	const bots = await createBots({ harness: hooked, lookup, context, agent: () => ({ model: MODEL }), memory, onError: (error) => errors.push(error), turns });

	const scout = await bots.create({ name: "Scout", instructions: "Research." });
	const routine = await addRoutine({ title: "Fares", prompt: "Check", cron: "@daily", bot: scout.id }, context);
	await writeFile(join(dir, "scout", "work-log.md"), "- checked fares\n");
	await memory.remember("Likes window seats", "profile", ["@scout"]);
	await sleep(400); // the folder watch waits for 250 ms of quiet
	return {
		bots,
		scout,
		routine,
		errors,
		dir,
		has: (...path: string[]) => existsSync(join(dir, ...path)),
		folders: async () => (await readdir(dir)).sort(),
		tags: async () => (await memory.all()).profile.map((fact) => fact.tags),
		rename: (name: string) => bots.update(scout.id, { name, instructions: "Research." }),
		running: async () => (await listRoutineViews(context)).map((view) => view.title).sort(),
		saved: async (folder: string) => ((JSON.parse(await readFile(join(dir, folder, "routines.json"), "utf8")) as { title: string }[]).map((def) => def.title).sort()),
		onCommit: (hook: () => Promise<void>) => void (onCommit = hook),
		onList: (hook: () => Promise<void>) => void (onList = hook),
		/** Moves the clock and fires what came due. */
		advance(ms: number) {
			clock.now += ms;
			for (const timer of [...timers]) {
				if (timer.at > clock.now) continue;
				timers.delete(timer);
				timer.run();
			}
		},
		async close() {
			await bots.close();
			await harness.close(context);
			await rm(temp, { recursive: true, force: true });
		},
	};
}
type Session = Awaited<ReturnType<typeof open>>;

// What can write a routines.json, and the titles the bot should have afterwards.
const writers: { name: string; titles: string[]; start: (session: Session) => Promise<unknown> }[] = [
	{ name: "a sync", titles: ["Fares"], start: () => syncRoutines(context) },
	{ name: "a routine added", titles: ["Added", "Fares"], start: (s) => addRoutine({ title: "Added", prompt: "x", cron: "@daily", bot: s.scout.id }, context) },
	{ name: "a routine edited", titles: ["Edited"], start: (s) => updateRoutine(s.routine.id, { title: "Edited", prompt: "x", cron: "@daily" }, context) },
	{ name: "a routine deleted", titles: [], start: (s) => deleteRoutine(s.routine.id, context) },
	{
		name: "a hand edit",
		titles: ["Fares"],
		start: async (s) => {
			const file = join(s.dir, "scout", "routines.json");
			await writeFile(file, await readFile(file, "utf8"));
			await sleep(400);
		},
	},
];

async function assertRenamed(session: Session, titles: string[]): Promise<void> {
	assert.deepEqual(await session.folders(), ["cua-bot", "ranger"]);
	assert.ok(session.has("ranger", "work-log.md"), "the work log moved");
	assert.deepEqual(await session.tags(), [["@ranger"]]);
	assert.deepEqual(await session.running(), titles);
	assert.deepEqual(session.has("ranger", "routines.json") ? await session.saved("ranger") : [], titles);
	assert.deepEqual(session.errors, []);
}

for (const { name, titles, start } of writers) {
	test(`${name} between a rename's commit and its move waits for the move`, { timeout: 20_000 }, async () => {
		const session = await open();
		try {
			let writing: Promise<unknown> = Promise.resolve();
			session.onCommit(async () => {
				writing = start(session);
				await Promise.race([writing, sleep(500)]);
			});
			await session.rename("Ranger");
			await writing;
			await syncRoutines(context);
			await assertRenamed(session, titles);
		} finally {
			await session.close();
		}
	});
}

const onceFiring = {
	name: "a once-routine's firing",
	titles: ["Fares"],
	start: async (session: Session) => session.advance(2 * 3_600_000),
};
for (const { name, titles, start } of [...writers, onceFiring]) {
	test(`${name} that listed the bots before a rename finishes before the folder moves`, { timeout: 20_000 }, async () => {
		const session = await open();
		try {
			if (name === onceFiring.name) {
				await addRoutine({ title: "Once", prompt: "x", cron: "@hourly", once: true, bot: session.scout.id }, context);
				await sleep(400); // its sleeper sets the timer, and the folder watch's own sync passes
			}
			const listed = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			session.onList(() => {
				listed.resolve();
				return release.promise;
			});
			const writing = start(session);
			await listed.promise;
			const renaming = session.rename("Ranger");
			const moved = await within(500, () => session.has("ranger"));
			release.resolve();
			await Promise.all([writing, renaming]);
			await syncRoutines(context);
			assert.equal(moved, false, "the folder stays while routines are being written");
			await assertRenamed(session, titles);
			await session.rename("Scout"); // refused if the old folder came back
			assert.deepEqual(await session.folders(), ["cua-bot", "scout"]);
		} finally {
			await session.close();
		}
	});
}

test("two renames of one bot at once move its folder twice", { timeout: 20_000 }, async () => {
	const session = await open();
	try {
		let second: Promise<unknown> = Promise.resolve();
		session.onCommit(async () => {
			second = session.rename("Ranger");
			await Promise.race([second, sleep(300)]);
		});
		await session.rename("Pilot");
		await second;
		await assertRenamed(session, ["Fares"]);
	} finally {
		await session.close();
	}
});

for (const [name, change] of [
	["renamed", (session: Session) => session.rename("Ranger")],
	["deleted", (session: Session) => session.bots.remove(session.scout.id)],
] as const) {
	test(`a bot created under the name of one being ${name} keeps its own folder`, { timeout: 20_000 }, async () => {
		const session = await open();
		try {
			let creating: Promise<unknown> = Promise.resolve();
			// A delete commits its topics first, so wait for the commit that frees the name.
			const hook = async (): Promise<void> => {
				const attempt = session.bots.create({ name: "Scout", instructions: "The second Scout." });
				const taken = await Promise.race([attempt.then(() => false, () => true), sleep(300).then(() => false)]);
				if (taken) return session.onCommit(hook);
				creating = attempt;
			};
			session.onCommit(hook);
			await change(session);
			await creating;
			assert.equal(await readFile(join(session.dir, "scout", "agent.md"), "utf8"), "The second Scout.\n");
			assert.equal(session.has("scout", "work-log.md"), false, "the first Scout's files are not in it");
			assert.deepEqual(session.bots.list().map((bot) => bot.instructions).sort(), name === "renamed" ? ["", "Research.", "The second Scout."] : ["", "The second Scout."]);
		} finally {
			await session.close();
		}
	});
}
