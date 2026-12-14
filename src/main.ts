// cua-bot service entry point. Run with `pnpm start` (or start.py). Opens the Pi Durable Harness on
// data/cua-bot.sqlite, resumes any unfinished or sleeping work, and accepts owner messages on
// POST http://127.0.0.1:43142/say (body: plain text; reply: the bot's answer as plain text).
// The same server hosts the routines GUI at http://127.0.0.1:43142/ (see src/web.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname, networkInterfaces, release, type, userInfo, version } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, Harness, section } from "@earendil-works/pi-durable";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { botLookup, createBots, createBotsExtension, DEFAULT_BOTS_DIR, readBots } from "./bots.ts";
import { createComputerExtension, defaultSpaceId, isThisComputer, listSpaces, openLiveStream, registrySpaces, screenControl, spaceLabel, spaceShell, spacesText } from "./computer.ts";
import { createConnections, listCuaSpaces, probeTcp } from "./connections.ts";
import { createLiveScreen } from "./live-screen.ts";
import { createBotToolSearchExtension } from "./tool-search.ts";
import { connectCua, createCuaExtension, defaultCuaCommand } from "./cua-mcp.ts";
import { createComputerView } from "./computer-view.ts";
import { type Approvals, createApprovals, describeApproval } from "./approvals.ts";
import { createAutostart } from "./autostart.ts";
import { connectExecutor, createExecutor, createExecutorExtension } from "./executor.ts";
import { createGrok } from "./grok.ts";
import { createJevRelevance } from "./jev.ts";
import { DATA_DIR, log } from "./log.ts";
import { createMachines, ownerHosts, resolveSsh } from "./machines.ts";
import { createMemory, createMemoryExtension, messageNote, migrateMemory } from "./memory.ts";
import { createPcExtensions, pcEnv } from "./pc.ts";
import { createPush } from "./push.ts";
import { LEGACY_ROUTINE_FILE } from "./routines-file.ts";
import { bindRoutines, createRoutinesExtension, routineDir, syncRoutines } from "./routines.ts";
import { today } from "./today.ts";
import { botOf, createTopicsExtension, readTopics } from "./topics.ts";
import { traceExtension } from "./trace.ts";
import { createTurns } from "./turns.ts";
import { createUpdates, dependencies, installedPackage, latestCua, latestPackage, runHere, updatePackages } from "./updates.ts";
import { createBotServer } from "./web.ts";
import { createVoice } from "./voice.ts";
import { createModelSettings } from "./model-settings.ts";
import { botAgent, botModel, botThinking, createBotModels } from "./models.ts";
const PORT = Number(process.env.CUABOT_PORT || 43142);
const ALLOWED_HOSTS = (process.env.CUABOT_ALLOWED_HOSTS ?? "").split(",").map((name) => name.trim()).filter(Boolean);
const CRASH_DIR = join(DATA_DIR, "crash");
mkdirSync(CRASH_DIR, { recursive: true });

const crash = (kind: string) => (error: unknown) => {
	const file = join(CRASH_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
	writeFileSync(file, `${kind}\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	log(`${kind}; crash report at ${file}`);
	process.exit(1);
};
process.on("uncaughtException", crash("uncaughtException"));
process.on("unhandledRejection", crash("unhandledRejection"));

const context = BACKGROUND_CONTEXT;
const models = createBotModels(); // providers from models.json; see src/models.ts

// The owner's memory, each fact tagged with the bots that get it. An install from before tags moves over first.
if (await migrateMemory({ dir: join(DATA_DIR, "memory"), botsDir: DEFAULT_BOTS_DIR, backupDir: join(DATA_DIR, "memory-backup-pre-tags") })) {
	log(`memory: moved to tags, backup in ${join(DATA_DIR, "memory-backup-pre-tags")}`);
}
// With TYPESAFE_API_KEY set, Jev judges which older facts and which lines of the receiving bot's work log each
// incoming message brings up; without it, keywords pick the facts and work logs are left to the bots.
const jev = Boolean(process.env.TYPESAFE_API_KEY?.trim());
const memory = createMemory({ dir: join(DATA_DIR, "memory"), botsDir: DEFAULT_BOTS_DIR, log, ...(jev ? { relevance: createJevRelevance() } : {}) });
log(`memory: what a message brings up is picked by ${jev ? "Jev, from older facts and work logs (TYPESAFE_API_KEY)" : "keyword search, from older facts"}`);
// Every turn that reaches a bot (src/turns.ts). An owner, bot or Grok Bot message first searches memory over the bot list as the
// Harness holds it, so message_bot works before createBots has run, and the log records what each search found.
const turns = createTurns(async (bot, message, read, ctx) => {
	const note = await messageNote(memory, message, bot, await readBots(read, ctx));
	if (note !== undefined) log(`memory: bot ${bot}: ${note.split("\n")[0]}`);
	return note;
});

const registry = createRegistry();
registry.install(
	defineExtension({
		name: "persona",
		sections: [
			section(
				"preamble",
				async () =>
					[
						"You are a bot in cua-bot, a self-hosted personal agent that runs 24/7 for one owner.",
						`The owner's email is ${process.env.OWNER_EMAIL || "(unset)"}. Mail to the owner goes through Gmail in Executor like any other mail.`,
						"The owner sees only what you send with send_message; your own text is private notes. Answer the owner's messages with send_message, and send it whenever something needs them, even mid-task; each message pops up in their browser. When nothing needs the owner, send nothing. Never email the owner unless they ask for an email.",
						`Your computers are the Cua Spaces ${await spacesText()}. Run CLI commands on one with space_bash, read its files (images too) with space_read, and delegate every on-screen task to computer_use, one at a time. All three take \`space\`, a Space's name or id; pick the Space the work needs, and switch whenever it moves. Without \`space\` they use the default.`,
						"For recurring or future work, create a routine with schedule. A message starting with [routine] is a routine firing: do the work, and send_message the owner only if the outcome needs them.",
						"Be brief.",
					].join("\n"),
				{ tag: false },
			),
			section("today", () => today(new Date()), { tag: false }),
		],
	}),
);
registry.install(traceExtension);
registry.install(createBotsExtension({ agent: botAgent, turns }));
// Side threads split out of a bot's chat, and manage_topic (src/topics.ts).
registry.install(createTopicsExtension({ bots: readBots }));
// Fits images to the model's limits, in a worker thread: the owner's pasted ones, and those read and space_read return.
const images = await createNodePhotonImages();
registry.install(createComputerExtension(registry, images));
registry.install(createBotToolSearchExtension());
// Web Push to every browser that turned notifications on in the web portal (data/push.json).
const push = createPush({ file: join(DATA_DIR, "push.json"), log });
// Every Cua Spaces tool, deferred until tool_search loads it. The rest of the bot works without the cua CLI.
const cuaCommand = process.env.CUA_MCP_COMMAND?.trim() || defaultCuaCommand();
const cuaConnect = connectCua(cuaCommand);
// One `cua mcp` session for the bots' cua_* tools and the web portal's Connections tab.
const cua = createExecutor(cuaConnect);
try {
	registry.install(await createCuaExtension(cuaConnect, { defaultSpace: defaultSpaceId(), call: cua }));
} catch (error) {
	log(`cua: \`${cuaCommand} mcp\` failed (${error instanceof Error ? error.message : String(error)}); Cua Spaces tools are off`);
}
registry.install(createRoutinesExtension());
// codemode over every tool, and the section saying the coding tools act on this PC by default.
for (const extension of createPcExtensions()) registry.install(extension);
// read, write, edit, bash, and powershell, on this PC or, given `machine`, on any SSH destination of the owner's.
const machines = createMachines(images);
registry.install(machines.extension);
registry.install(createMemoryExtension({ memory, bots: readBots, log }));
const executorUrl = process.env.EXECUTOR_MCP_URL?.trim();
const executorKey = process.env.EXECUTOR_API_KEY?.trim();
let approvals: Approvals | undefined;
if (executorUrl && executorKey) {
	const executor = createExecutor(connectExecutor(executorUrl, executorKey));
	approvals = createApprovals({
		file: join(DATA_DIR, "approvals.json"),
		call: (name, args) => executor(name, args),
		// Decisions come from the web portal, which listens only once `lookup` and `harness` are set.
		notify: (text, filedBy) => turns.approval(lookup, filedBy, text, harness, context),
		// A card a topic filed opens that topic.
		filed: (approval) =>
			void (async () => {
				const from = approval.conversationId;
				const bot = from === undefined ? undefined : await botOf(harness, from, context);
				const topic = from !== undefined && bot !== from ? { topic: from } : {};
				await push.send({ title: "Approval needed", body: describeApproval(approval), tag: approval.id, ...(bot === undefined ? {} : { bot }), ...topic });
			})(),
	});
	registry.install(createExecutorExtension({ executor, approvals, ...(process.env.OWNER_EMAIL ? { ownerEmail: process.env.OWNER_EMAIL } : {}) }));
} else {
	log("executor: EXECUTOR_MCP_URL or EXECUTOR_API_KEY unset; Gmail and Calendar are off");
}

const DATABASE = join(DATA_DIR, "cua-bot.sqlite");
const storage = await openNodeSqliteStorage(DATABASE);
const harness = await Harness.open(storage, { models, registry, env: pcEnv }, context);
const root = await harness.root(context, { agent: botAgent() });
// Each bot's conversation and the files in its folder. Routines and createBots work through it, and the approval
// card finds the bot that asked through it.
const lookup = botLookup(harness, root);
const logRoutineSyncFailure = (error: unknown) =>
	log("routine file sync failed:", error instanceof Error ? error.message : String(error));
bindRoutines({ harness, bots: lookup, turns, legacyFile: LEGACY_ROUTINE_FILE, onError: logRoutineSyncFailure });
// The name of the Space on the live screen, for the computer pane. Cua answers it in a round trip, which only the
// pane's snapshots wait for.
const space = () => (screenControl.space === undefined ? undefined : spaceLabel(screenControl.space));
harness.resume();
// The bots come before the first routine sync, so their watch on the bot folders already sees any hand edit to a
// routines.json that the sync doesn't.
const bots = await createBots({
	harness,
	lookup,
	context,
	agent: botAgent,
	memory,
	onError: logRoutineSyncFailure,
	sent: (bot, text, topic) =>
		void push.send({ title: topic === undefined ? bot.name : `${bot.name} · ${topic.name}`, body: text, bot: bot.id, ...(topic === undefined ? {} : { topic: topic.id }) }),
	turns,
	computer: (conversation) =>
		createComputerView({
			harness,
			storage,
			conversation,
			shotsDir: join(DATA_DIR, "shots"),
			context,
			space,
			topics: async () => (await readTopics(harness, context)).filter((topic) => topic.bot === Number(conversation.id) && topic.closed === undefined),
		}),
});
log(`bots: ${bots.list().map((bot) => bot.name).join(", ")}`);
await bots.resumeAfterLogin();
const synced = await syncRoutines(context);
log(
	`routines: ${synced.total} from ${routineDir()} (created ${synced.created}, updated ${synced.updated}, deleted ${synced.deleted}${synced.adopted ? ", adopted existing" : ""})`,
);
log(`cua-bot up: model ${botModel().provider}/${botModel().modelId}, reasoning ${botThinking()}, root ${root.id}`);

// Grok Bot's messages, each to its bot here, which decides whether the owner hears of it.
const grokDir = process.env.CUABOT_GROK_DIR?.trim();
const grok = grokDir
	? createGrok({
			dir: grokDir,
			file: join(DATA_DIR, "grok.json"),
			bots: lookup,
			turns,
			read: harness,
			context,
			log,
			onError: (error) => {
				const reason = error instanceof Error ? error.message : String(error);
				log(`grok: forwarding failed: ${reason}`);
				void push.send({ title: "Grok Bot's messages aren't reaching your bots", body: reason, tag: "grok" });
			},
		})
	: undefined;
grok?.start();
log(`grok: ${grokDir ? `forwarding messages from ${grokDir}` : "CUABOT_GROK_DIR unset; forwarding is off"}`);

// POST /say: an owner message to the main bot, answered with what the bot sent the owner by the end of its turn.
const mainChat = await bots.chat();
if (mainChat === undefined) throw new Error("The main bot has no chat.");

const live = createLiveScreen(openLiveStream);
// When a task or the owner moves the screen to another Space, the open panes reconnect to that Space's stream.
let shownSpace = screenControl.space;
screenControl.subscribe(() => {
	if (screenControl.space === shownSpace) return;
	shownSpace = screenControl.space;
	live.restart(`the live screen moved to ${shownSpace}`);
});
// This computer's network addresses: the Connections tab places SSH hosts and Spaces with them, and the web portal
// tells a browser on this computer from one elsewhere. Read on each use, because an interface such as a VPN's can get
// its address after cua-bot starts at sign-in.
const addresses = () => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((nic) => nic.address));
// The Connections tab: this computer, which runs the Harness and every bot, then the owner's SSH machines and the Spaces.
const defaultSpace = defaultSpaceId();
const connections = createConnections({
	here: {
		name: hostname(),
		os: process.platform === "win32" ? `${version()} (${release()})` : `${type()} ${release()}`,
		user: userInfo().username,
		addresses,
		pid: process.pid,
		startedAt: Date.now() - Math.round(process.uptime() * 1000),
		database: DATABASE,
	},
	hosts: ownerHosts,
	resolve: resolveSsh,
	probe: probeTcp,
	spaces: () => listCuaSpaces(cua),
	fallback: registrySpaces,
	...(defaultSpace === undefined ? {} : { defaultSpace }),
});
// Settings > General: start.py at sign-in.
const autostart = createAutostart({ startScript: join(import.meta.dirname, "..", "start.py") });
// Settings > General's Versions: Pi, the cua SDK and cua here, cua on every other computer with a Space, and their updates.
const updates = createUpdates({
	hereName: hostname(),
	hereWindows: process.platform === "win32",
	installed: installedPackage,
	latestPackage,
	latestCua,
	spaces: () => listCuaSpaces(cua),
	isHere: isThisComputer,
	run: (where, command) => (where === "here" ? runHere(command) : spaceShell(where.id, command)),
	dependencies,
	updatePackages,
});
// Settings > Model: the model and reasoning effort in .env, applied to every bot without a restart.
const modelSettings = createModelSettings({ models, apply: bots.applyAgent });
createBotServer({ say: (text) => mainChat.say(text), bots, memory, memoryBots: () => bots.list(), images, voice: createVoice(), context, log, control: screenControl, spaces: listSpaces, live, thisComputer: { addresses, isSpace: isThisComputer }, push, connections, autostart, updates, modelSettings, allowedHosts: ALLOWED_HOSTS, ...(approvals === undefined ? {} : { approvals }) }).listen(PORT, "127.0.0.1", () =>
	log(`listening: web portal http://127.0.0.1:${PORT}/ · chat POST http://127.0.0.1:${PORT}/say`),
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		log(`${signal}: closing`);
		await grok?.stop();
		await bots.close();
		await harness.close(context);
		machines.close();
		process.exit(0);
	});
}
