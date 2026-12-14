# Troubleshooting

[Back to README](../README.md)

Start with `node --env-file-if-exists=.env src/preflight.ts` while the bot is stopped. It checks the model, the Space, Executor's connected accounts and the port, one line each, without printing secrets.

## Logs and crash reports

| Path | Contents |
| --- | --- |
| `data/logs/cua-bot.log` | Service log, one line per event. Lists the bots on start (`bots: ...`), web edits to them, and failed pushes as `push:` lines. |
| `data/logs/stdout.log` | stdout and stderr of the process `start.py` launched, including the full `pnpm update` output. A `start.py` run at sign-in logs here too, under a `--- start.py at` line. |
| `data/crash/` | Crash reports. Each file is named by the time and holds the stack trace. |
| `~/.cua/cua-bot-update.log` | On each computer Settings > General updated cua on: the installer's and `cua host setup`'s output, ending in a `cua-bot-update: done` or `cua-bot-update: failed` line. The script it ran is beside it, as `cua-bot-update.sh` or `cua-bot-update.ps1`. |

## Data files

| Path | Contents |
| --- | --- |
| `data/cua-bot.sqlite` | Harness database: every bot's transcript, the bot list, sleeping routines and their last-fired times. |
| `bots/<folder>/` | Each bot's `agent.md` and `routines.json` (only when it has routines). Edit them directly or in the web portal; the bot syncs from them. A bot also keeps the files for its own work here: `work-log.md`, its record of what it did and what you decided, one dated line each, and any lists it tracks. |
| `data/memory/` | Memory for every bot, each fact tagged with the bots that get it: `profile.md`, `log/YYYY-MM.md`, and your tags in `tags.json`. |
| `data/memory-backups/` | One dated folder per `change_memory` call, each a full copy of `data/memory/` from just before the main bot changed facts. To restore, stop the bot and copy a folder's contents back over `data/memory/`. Nothing prunes them; delete old ones when you like. |
| `data/memory-backup-pre-tags/` | A copy of the shared memory and each bot's `memory/` from before tags, made once by the move at startup. Safe to delete once you're happy with the result. |
| `data/shots/` | Screenshots taken during computer use. |
| `data/sent/` | Copies of the images bots sent you with `send_message`, named `<conversation>-<call id>-<index>.<ext>`. Deleting one leaves a broken image in the chat. |
| `data/approvals.json` | Waiting approval cards, plus the last 200 decided with Executor's answer. |
| `data/push.json` | The Web Push VAPID key pair and each subscribed browser. Delete it to make new keys; open browsers re-subscribe on their next page load. |
| `data/grok.json` | When Grok Bot forwarding was first turned on, and the last message forwarded from each Grok chat. |
| `data/cua-bot.pid.json` | The running service's pid, written by `start.py` and removed by `stop.py`. |

## Expired login

If the chat says **Error: OpenAI login failed** and shows `invalid_grant`, renew the bot's sign-in on the computer running cua-bot. From the project folder, run `python stop.py`, then `node src/login.ts openai`. Complete the browser sign-in and wait for the terminal to confirm it saved the credential. Run `python start.py`. For xAI, use `node src/login.ts xai`.

At startup, cua-bot resumes chats and open topics that stopped when a login refresh failed. It continues the saved turn and reads the queued messages even if the browser is closed. Other errors and manually stopped turns stay stopped.

## Common problems

**The microphone is missing or transcription fails.** Check Settings > General > Voice to text and reload any other open tabs. Use HTTPS or localhost. On the bot host, check that [Handy's file cleanup fork](https://github.com/stanley50z/Handy/tree/custom) lists `--post-process` in `--help`. Set `CUABOT_HANDY` if the executable is elsewhere. Check the installed speech model and cleanup settings in Handy. The service records failures as `voice:` lines in `data/logs/cua-bot.log`. Crash reports are in `data/crash/`.

**A routine file change did nothing.** An invalid `routines.json` (bad JSON, bad cron, duplicate ids, more than 50 entries) is rejected whole. The log says why, and that bot's running routines keep going.

**A call to another machine hangs about 40 seconds, then fails.** The machine is asleep or unreachable. The next call tries again.

**A call to another machine fails on the host key.** Connect once with `ssh <machine>` so its key is in `~/.ssh/known_hosts`. pi-env never writes to that file.

**The bot has no `cua_*` tools.** `cua mcp` didn't start; the log says why. Set `CUA_MCP_COMMAND` if `cua` isn't where the bot looks.

**The computer pane stays black.** If the caption says Connecting…, the live stream is down and the pane retries with backoff. Otherwise the browser lacks WebCodecs; use a current Chrome or Edge.

**A cua update stays at Updating….** Read `~/.cua/cua-bot-update.log` on that computer. While its host service restarts, the Space doesn't answer, so the row can't read the log until it's back. If the update failed at `cua host setup`, run `cua host setup` there by hand with the same `--runner`, `--name` and, for a direct host, `--direct` as its `~/.cua/host/config.json`.

**The live screen of a Mac fails with "Screen Recording is not granted to Cua Spaces yet".** The Mac's host service has lost its Screen Recording permission. `cua host status` on that Mac lists what's missing. When its runner is `launchd`, the service is the file `~/.cua/host/bin/cua-spacesd`, and macOS drops the permission whenever a cua update replaces that file; switching the old entry off and on in System Settings doesn't bring it back. Run `cua host migrate` there (with the Cua Spaces app installed) to move the service into the app, then allow Screen Recording and Accessibility for Cua Spaces at the Mac. The app's permission is expected to survive its updates.

**An update of Pi or the cua SDK failed its check.** The row shows `pnpm check`'s errors. `package.json` and `pnpm-lock.yaml` are already back as they were. A big jump in a 0.x package can change its API, so cua-bot's code has to change before it can move to that release.

**`start.py` refuses to start.** `data/cua-bot.pid.json` points at a live process that answers on the bot's port. Run `python stop.py` first.

**Windows reports a Task Scheduler launch failure.** Check `data/logs/stdout.log` for the scheduler error or Python traceback. The account running the command must be signed in and able to register and run its own tasks. Run `python -B -m unittest discover -s test -p test_launcher.py` to test start, restart, and stop with a temporary loopback server and its own PID file.

**The bot didn't come back after a restart.** Turn on Settings > General > Start when I sign in. It starts the bot when you sign in, not at boot, so a machine that sits at the sign-in screen stays off. If it's on and the bot still didn't start, look for the `--- start.py at` line in `data/logs/stdout.log`.
