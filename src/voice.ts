// Experimental dictation. The browser supplies a mono WAV. Only Handy needs the speech model and cleanup credentials.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ENV_FILE, withEnvValues } from "./model-settings.ts";

const run = promisify(execFile);

/** Find the desktop installation even when the bot starts at sign-in with a minimal PATH. */
function handyCommand() {
	if (process.env.CUABOT_HANDY?.trim()) return process.env.CUABOT_HANDY.trim();
	const paths = process.platform === "darwin"
		? ["/Applications", join(homedir(), "Applications")].map((dir) => join(dir, "Handy.app", "Contents", "MacOS", "handy"))
		: process.platform === "win32"
			? [process.env.LOCALAPPDATA, process.env.ProgramFiles].flatMap((dir) => dir ? [join(dir, "Handy", "handy.exe")] : [])
			: [];
	return paths.find(existsSync) ?? "handy";
}

/** Run the fork's file mode. Handy logs transcripts to stderr, so never forward the command error verbatim. */
export async function transcribeFile(file: string, signal: AbortSignal) {
	const { stdout } = await run(handyCommand(), ["--transcribe-file", file, "--post-process", "--json"], {
		windowsHide: true, signal, maxBuffer: Infinity,
	}).catch((error: NodeJS.ErrnoException) => {
		if (signal.aborted) throw signal.reason;
		if (error.code === "ENOENT") throw new Error("Handy was not found on the bot host. Set CUABOT_HANDY to its executable.");
		throw new Error("Handy could not transcribe the recording. Check the speech model and --post-process support on the bot host.");
	});
	let result: unknown;
	try {
		result = JSON.parse(stdout);
	} catch {
		throw new Error("Handy did not return JSON. Check the installed fork on the bot host.");
	}
	if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string" ||
		!("post_process_failed" in result) || typeof result.post_process_failed !== "boolean") {
		throw new Error("Expected a transcript from the Handy fork with --post-process support.");
	}
	return { text: result.text.trim(), cleanupFailed: result.post_process_failed };
}

/** Settings > General controls dictation for every client of this bot host. */
export function createVoice({ envFile = ENV_FILE, enabled = process.env.CUABOT_VOICE === "on", transcribe = transcribeFile } = {}) {
	return {
		get enabled() { return enabled; },
		set(value: boolean) {
			const env = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
			writeFileSync(envFile, withEnvValues(env, { CUABOT_VOICE: value ? "on" : "off" }));
			enabled = value;
		},
		async transcribe(audio: AsyncIterable<Uint8Array>, signal: AbortSignal) {
			const dir = await mkdtemp(join(tmpdir(), "cua-bot-voice-"));
			const file = join(dir, "speech.wav");
			try {
				await writeFile(file, audio, { signal });
				return await transcribe(file, signal);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	};
}
