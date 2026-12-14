# Web portal

[Back to README](../README.md)

Open `http://127.0.0.1:43142/`. The server listens on loopback only and has no login, the same trust as `/say`.

## Open it from your phone

Put [Tailscale Serve](https://tailscale.com/kb/1312/serve) (Tailscale's HTTPS proxy for your private network) in front of the bot, and name the proxy in `.env`:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:43142
```

```sh
CUABOT_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net
```

Restart the bot, then open `https://<machine>.<tailnet>.ts.net/` on the phone. `http://<tailscale-ip>:43142` can't work, because nothing listens on that address. Notifications and the live screen also need HTTPS.

Every device on your tailnet can then use the bot without a login, including its computer control. On iPhone and iPad, no browser tab gets notifications, only a Home Screen web app. In Safari, Chrome or Edge, tap Share, then Add to Home Screen, keep Open as Web App on if it's offered, and turn on notifications from the Home Screen icon. An icon added before 2026-11-12, when the page got its web app manifest, opens without Web Push: delete it and add it again.

The layout is three columns: bots on the left, the chat in the middle, the Space's screen on the right. A rail on the far left switches to Routines (clock icon), Memory (page icon) and Settings (gear).

## On a phone

A window under 900px wide or 500px tall shows one screen at a time. That covers a phone upright or on its side. The rail becomes a tab bar along the bottom.

- **Chat** opens on the bot list. Tap a bot for its chat, and the arrow at the top left goes back to the list. The tab bar hides while a chat is open, so the message box and the keyboard get the room.
- **Computer** is the screen button at the top right of a chat. It carries an amber dot while a bot drives the screen. The live screen streams only while this screen or its expanded view is open.
- **Memory** and **Settings** open on their list of tags or tabs, and a row opens its page the same way.
- **Routines** shows a card per routine.

Each step is a history entry, so the browser's Back returns the way the arrow does. Opening the page with no hash lands on the bot list. A link that names a place opens that place.

On a touch screen, whatever its size:

- Tap a message for its toolbar (React, Reply). Tap it again, or anywhere else, to put the toolbar away.
- Hold a finger on a bot to pin it above the list or unpin it, as a right-click does with a mouse.
- While the on-screen keyboard is up, Return starts a new line in the message box and the arrow button sends. With a hardware keyboard, as on an iPad with a keyboard attached, Enter sends as on a computer.
- The bar over selected text sits under the selection, clear of the phone's own Copy menu.
- In the expanded screen with control, taps and drags reach the Space. The keyboard button beside I'm done brings the phone's keyboard up and puts it away. A hardware keyboard, such as an iPad's Bluetooth keyboard, types into the Space without it; tap the button only for accented letters typed with dead keys, or for an input method. A touch screen can't right-click or scroll the Space's screen.

In the phone layout, Turn on notifications is the bell at the top of the bot list. It goes away once notifications are on.

## Links and history

The URL hash keeps your place, so a reload, Back, or a copied link lands in the same spot.

| Key | Values | When absent |
| --- | --- | --- |
| `view` | `routines`, `memory`, `settings` | The chat |
| `tab` | `chat`, `model`, `approvals`, `connections`, `tags` | Settings' General tab |
| `tag` | A memory tag, in Memory | Every bot |
| `bot` | A bot id | The main bot |
| `topic` | A topic id | The bot's main chat |
| `pane` | `list`, `computer`; only the [phone layout](#on-a-phone) reads or writes it | The chat, or the page a list row opens |

For example `#view=settings&tab=connections` or `#view=memory&tag=job-bots`. Each new view or tab is a history entry; switching bots replaces the entry. In the phone layout, opening a bot or a tag from its list adds an entry too. Old links of the form `#bot=<id>` still open that bot's chat.

## Bots

Each bot has a row with its newest message, and a pulsing dot while it works. Click a row to open that bot's chat. The + button adds a bot.

The pencil next to the chat title opens the bot's settings: its agent file (with its path) to read or edit, its name, its avatar, its model and reasoning effort, and Delete. Use default follows Settings > Model. The efforts listed are the ones the picked model supports, and a change reaches the bot on its next turn. Everything the bot does on screen through `computer_use` runs on the same model and effort.

**Avatars.** Each bot shows as a small character that blinks every few seconds and, at the larger sizes, now and then glances aside. Each bot keeps its own rhythm, and the motion stops when the system asks for reduced motion. Click the big avatar in the dialog to pick a shape (hover one for its name) and a color; Reset goes back to the bot's default. The pick applies when you save. A new bot gets a shape and a color no other bot wears yet, while any are left. In the sidebar, the main bot's avatar has an orange star on its corner.

**Messages between bots** are hidden unless you turn on Show messages between bots in Settings. With it on, a message shows in the sender's reply as "Message to <name>" and in the recipient's chat as "Message from <name>", and a bot's row can show the newest one. With it off and Show tool steps on, a `message_bot` call shows as a "Messaged <name>" chip.

## Chat

A bot talks to you only through its `send_message` tool ([src/bots.ts](../src/bots.ts)), whether it calls the tool directly or from a `codemode` script. Its text between tool calls is private working notes and never shows. Replies from before 2026-11-03 04:05 UTC, when that tool arrived, still show their text.

- Messages stream in as the bot writes them, in a grey bubble.
- A message can carry images: `send_message` takes `images`, paths of PNG, JPEG, GIF or WebP files on the computer cua-bot runs on, such as a screenshot under `data/shots/`. The tool copies each one to `data/sent/` and the images appear under the text once copied. Click one to open it in the image viewer. A path that can't be read comes back to the bot as an error naming it. The push notification carries only the text.
- Each message shows its time under it. Hover for the full date.
- While a reply runs, the chat title says Working or Using the computer.
- Enter sends, Shift+Enter adds a line, the stop button ends the current reply. Ctrl+Enter (Cmd+Enter on a Mac) sends the other way from Settings > Chat's choice for a busy bot, so by default it waits for the turn to end. Settings > Chat can make Ctrl+Enter the send key instead; Enter then adds a line and Ctrl+Shift+Enter sends the other way. A touch keyboard [differs](#on-a-phone).
- A message sent while the bot is busy reaches it after the tool call it's running, in the same turn, so you can correct it without pressing stop. A running computer-use task stops once its current action finishes, so the bot reads the message right away and starts a new task if one is needed. Settings > Chat can make it wait for the turn to end instead.
- “Sending…” lasts until cua-bot accepts your message. If a login expires, the chat shows which provider needs attention and its original error below. You can close the tab. After you [sign in again](troubleshooting.md#expired-login) and start cua-bot, it resumes the conversation with your saved messages. You don't need to resend them.

**Tool steps.** With Show tool steps on, each tool the bot used shows as a chip above its reply. Chips from consecutive steps that sent nothing run on in one wrapping row, up to the next message. Click a finished chip for the tool's result; screenshots appear as thumbnails, and clicking one opens it in the image viewer. A turn where nothing needs you shows only its chips. With the setting off (the default), that turn shows nothing.

**Routine runs.** With Show routine runs on, each firing shows as a line in the conversation.

**Approval cards.** When the bot wants to email anyone but you, or delete something, a card appears under its reply. Edit the email if you like, then send or discard it. Nothing goes out until you click. See [How it works](architecture.md#approval-cards).

## Voice to text (experimental)

Turn on **Settings > General > Voice to text** on a host running the [Handy fork with file cleanup](https://github.com/stanley50z/Handy/tree/custom). The switch is off by default. Configure a downloaded speech model, a cleanup provider and a prompt in Handy on that host. Open the portal over HTTPS or localhost and allow microphone access when you first record.

Click the microphone and speak. You can keep typing while recording.

- **Send** or your usual send key transcribes the recording and submits one message with your text, quotes and images to the selected bot or topic.
- **✓** adds the transcript to your draft for editing.
- **×** or **Escape** discards the recording. Leaving the chat while the microphone is open also discards it.

The browser uploads the audio when you click the checkmark or send. The bot host deletes the temporary WAV after Handy finishes. Handy sends the transcript to its configured cleanup provider. If cleanup fails, the original transcript stays in your draft for review. If transcription fails, the bot receives nothing.

## Pasted images

Paste an image (a screenshot, or Copy image in a browser) into the message box and it waits there as a thumbnail; its ✕ removes it. Send with or without text, and the bot gets the images after your text.

A paste that also carries plain text, such as spreadsheet cells, pastes the text instead. Your bubble shows the images; click one to open it in the image viewer over the chat. Escape, the ✕, or a click outside the image closes it. Each bot keeps its own, but a reload drops them.

## Quotes, quick replies and reactions

Hover a message for its toolbar, or tap it on a touch screen. Reply quotes the whole message. To quote part of one, select the text and click Add to chat, or press Ctrl+L.

A quote lands in the message box as a chip at your caret, so you can alternate: quote, reply, quote, reply. Backspace or the chip's ✕ removes it. Each bot has its own draft, typed text and chips together, kept in this browser across reloads. The bot gets the message in the same order, each quote as markdown `> ` lines with your text between them, separated by blank lines. Your bubble shows the quotes as grey blocks in place.

The bar over selected text has three rows: quick replies (Yes, No, Explain), the quick emoji, then Add to chat. It opens below the selection when there's no room above. A quick reply or emoji works like Add to chat and also types that reply after the quote, so you can edit it before sending.

On a bot reply, the smiley opens the quick emoji (👍 👎 ❤️ 😂 🎉 😮 unless you change them in Settings). Your reactions show as pills under the reply; click one to take it back. A reaction is a `cua-bot.reaction` entry in the bot's transcript (taking it back is another), so it survives a reload and shows in every open tab.

A reaction wakes the bot. It starts a turn with `[The owner reacted 👍 to your message: "…"]`, so standing instructions like "a 👍 means I submitted it" run right away. Taking one back wakes it too, so it can correct anything it did because of the reaction. When there's nothing to do, the bot ends the turn without calling `send_message` and you hear nothing.

If the bot is working, the change waits for that turn to end, and until then only the tab you clicked in shows it. Undoing a change that is still waiting withdraws it, and the bot sees neither. Stop drops waiting changes the same way it drops queued messages, so the pills go back to how they were.

## Topics

A topic is a side thread split out of a bot's chat, so a temporary matter stays out of the bot's main conversation ([How it works](architecture.md#topics)). The right column lists the open bot's open topics under the live screen. Each card shows the topic's name, who opened it, how many messages its thread has and the newest one. A dot means the bot wrote there since you last looked, and a pulsing dot means it is working there.

- **Open one.** Click + New topic and type a name, or choose Open as topic on a message's toolbar to start one with that message. A bot can open topics too, with its first message to you.
- **Fill it.** Drag a message onto a card by the handle on its toolbar. A message is in one topic at a time, so dropping it on another card moves it. In the chat, a message in a topic wears the topic's strip across the top of its bubble, grey once the topic closed.
- **Reply in it.** On a message in an open topic, Reply becomes Reply in topic, and quoting text from it does the same: the message box gets a purple Replying in label, and what you send goes to that topic only. The chat stays where it is. The label's ✕ sends to the main chat instead.
- **Show it.** Click a card or a strip. The chat header turns purple and the chat shows just the topic: the main-chat messages in it, then its own thread. Everything you send there goes to the topic. Click the topic's name to rename it, ← All or the card again to go back.
- **Close it.** Done in the topic's header, or Close on a card. The bot then posts the outcome in one line in the main chat. Closing doesn't need you: the bot closes topics it considers settled the same way. Click a grey strip to reopen its topic.

Each topic keeps its own draft. A notification from a topic opens that topic.

## Computer pane

The right column shows a Space's screen live, plus each click and keystroke of the open bot's most recent computer-use task. The heading picks the Space on screen: choose any of your Spaces there, whether a bot is using one or not, then click Take control to drive it. Switching hands back control of the Space you left, so a task waiting on it carries on. When any bot starts a computer-use task, the pane switches to that task's Space, so the newest switch, yours or a bot's, wins. The pane stays on that Space after the task ends, across restarts too. Before any switch, it shows the default Space. While you have control, a bot's task doesn't switch the screen. A task on another Space then runs there, the frame stays plain, and the status above it names that Space. When the open bot's last task ran on a Space other than the one on screen, the steps heading names it. The frame turns amber while a bot is driving the Space on screen.

The steps fold into one line under the screen: how many there were and the newest one. Click it to open them in place of the topic list, and again to fold them. The steps are the open bot's newest computer task from its chat or any of its open topics; the heading names the topic one came from.

All open panes share one media session: up to 60 fps at the display's native resolution, roughly 150 KB/s on a quiet 1080p screen and more when it changes a lot, decoded with WebCodecs. cua-bot marks each keyframe's H.264 SPS as never reordering frames, because the Mac's encoder leaves that out and Chrome's hardware decoder then held 4 frames back, about 300 ms at the old 15 fps ([src/h264.ts](../src/h264.ts)). A pane streams only while its tab is visible and the pane is on screen, unless you have control. The session closes when the last pane closes. If the stream is down, or the browser lacks WebCodecs, the pane stays black. The caption says Connecting… while it retries, or that the browser can't play the live screen.

When the Space on screen is the computer your browser runs on, the pane never streams, because it would film itself, and Expand and Take control are off, because your input would loop back into the same desktop. The pane says you're on this computer, and the steps still show. A Space counts as this computer when its spacesd reports the hostname of the computer cua-bot runs on. Your browser counts as being on it when it opens `http://127.0.0.1:43142/` there, or the Tailscale Serve name from there. A browser on another computer that reaches the bot through an SSH tunnel looks local too, so it gets the same treatment.

### Expanded screen and Take control

Click the live screen (it shows an Expand badge) to fill the window with it. If no bot is driving that Space, the click also gives you control. While a bot drives it, you watch, and a bar under the screen shows what the bot is doing, with a Take control button. To always open for watching, turn off Take control when I open the live screen in [Settings](#chat-1). The Take control button in the pane's header always opens the view in control, pausing any bot that's driving.

While you have control, your mouse, wheel and keyboard drive the Space's computer, and the bot's on-screen steps wait until you click I'm done. A running computer task then carries on from where you left the screen. Closing the view with ✕ also hands the screen back, as does closing every cua-bot tab. Escape goes to the Space while you drive, so close with ✕.

## Routines

Lists every bot's routines with the bot, the schedule in words (hover for the cron spec), next run and last run. Add, edit, run now and delete from here, with a live preview of the next runs while you type a cron schedule. Turn on Run only once and the routine fires at its next matching time, then disappears from the list.

A new routine goes to the bot whose chat you had open unless you pick another; an edited routine stays with its bot. Everything saved here lands in that bot's `routines.json`. File rules are in [How it works](architecture.md#routines).

## Memory

The sidebar lists tags with their fact counts: Every bot, the ones you made in [Memory tags](#memory-tags), one per bot, and Untagged while any fact reaches no bot.

The open tag shows its lasting facts, then its dated ones, newest first. Each section ends in an add line that saves under that tag. Under each fact are its other tags and a **+ Tag** button, whose checklist saves each tick at once. The pencil rewords a fact in place and keeps its date and tags: Enter or clicking away saves, Escape cancels. Forget a fact with its ✕. The search box finds facts under every tag at once and shows all their tags.

## Settings

Settings has six tabs in its own sidebar.

### Chat

Saved in this browser's `localStorage` (`cua-bot.settings`), so each browser keeps its own.

| Setting | Default | Effect |
| --- | --- | --- |
| Show messages between bots | off | See [Bots](#bots) |
| Show tool steps | off | See [Chat](#chat) |
| Show routine runs | off | See [Chat](#chat) |
| Take control when I open the live screen | on | See [Expanded screen and Take control](#expanded-screen-and-take-control) |
| Send with | Enter | Enter sends, or Ctrl+Enter sends and Enter adds a line. The other key (Ctrl+Enter, or Ctrl+Shift+Enter) sends with the other choice below |
| Messages sent while a bot is working | After its current step | After its current step puts the message in the running turn and stops any running computer-use task after its current action; When it finishes holds it for a turn of its own |
| Quick replies | Yes, No, Explain | One phrase per line |
| Quick emoji | 👍 👎 ❤️ 😂 🎉 😮 | Typed or pasted in any spacing; anything that isn't an emoji is dropped when you leave the field. Clearing it hides the smiley. |

### Model

Picks the default model and reasoning effort for the bots ([src/model-settings.ts](../src/model-settings.ts)). A bot can override either in its edit dialog. The list holds each model with a key in `models.json` or a sign-in from `node src/login.ts`, and the efforts follow the picked model. A change saves `CUABOT_MODEL` and `CUABOT_REASONING` to the computer's `.env` and reaches every bot on its default on its next turn, with no restart.

### Approvals

**Apply Gmail labels without asking** (off by default) lets bots add or remove your own Gmail labels with no approval card. Archiving, trashing, marking read or starring, and Gmail's built-in labels such as Trash or Inbox still ask. A change saves `CUABOT_AUTO_APPROVE_GMAIL_LABELS` to the computer's `.env` and applies to the next call, with no restart.

### Memory tags

Your own tags for sharing facts with a group of bots. **New tag** adds one. Click a bot to add it or take it out, and edit the name in place. Deleting a tag warns you when facts would be left with no tag; those move to Untagged in Memory. Every bot and each bot's own tag are always there and aren't listed.

### Connections

Lists the computers the bot can reach ([src/connections.ts](../src/connections.ts)). Each visit and Check again runs a fresh check (`GET /api/connections`), which takes up to about 3 seconds.

**This computer** comes first. The Harness, every bot and their routines live there. Its row shows the OS, user, process id, start time and database, plus any SSH alias that points at it.

**SSH hosts** come next, one per host in your `~/.ssh/config`, resolved with `ssh -G`. Aliases that reach the same user, address and port share a row. A host shows Online when its SSH port accepts a TCP connection within 3 seconds. That says the machine is up, not that the login works. Online hosts sort first.

**Cua Spaces** sit under the computer that provides them, with OS, phase, spacesd version and id:

- a `direct:<address>:<port>` Space under the host with that address,
- a `local:` Space under this computer,
- a relay Space under the host its `host_name` names,
- anything else, like cloud Spaces, under Other Spaces.

The Default label marks the bots' default Space: `computer_use`, `space_bash` and `space_read` use it when the bot names no Space, and the live screen shows it until a computer-use task moves it. The bots can use every Space listed here. The list is Cua's live one (`list_spaces`, through the same `cua mcp` session as the bots' `cua_*` tools). If Cua doesn't answer, the tab shows `~/.cua/spaces.json` without status and says why.

The tab blurs users, SSH addresses, `direct:` Space ids and the database path, so a screenshot doesn't leak them. Click one (or focus it and press Enter) to reveal it until the next check.

### General

General opens first in Settings. It holds Start when I sign in, [Voice to text](#voice-to-text-experimental) and the Versions list.

**Start when I sign in** (off by default) runs `start.py` each time you sign in to the bot's computer, so a restart doesn't leave the bots off until someone starts them. Unlike the Chat tab, it's saved on that computer, not in the browser ([src/autostart.ts](../src/autostart.ts)). None of these entries needs admin rights:

| OS | Entry |
| --- | --- |
| Windows | Value `cua-bot` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, running `start.py` with `pythonw`, so no console window opens |
| macOS | `~/Library/LaunchAgents/cua-bot.plist` |
| Linux | `~/.config/autostart/cua-bot.desktop`, for desktop sessions that follow the XDG autostart spec |

The interpreter is the one `start.py` last ran under (Windows uses `pythonw.exe` from the same folder). On macOS and Linux the entry also carries the bot's `PATH`, so `node` and `pnpm` are found at sign-in. If you move the checkout or change Python, turn the setting off and on again. On other OSes the toggle is disabled.

**Versions** lists what cua-bot runs on and its newest release ([src/updates.ts](../src/updates.ts)). It checks again each time you open the tab or click Check again:

| Row | Installed | Newest |
| --- | --- | --- |
| Pi, on the computer cua-bot runs on | `@earendil-works/pi-durable` in `node_modules` | npm's `latest` |
| cua SDK, same computer | `@trycua/cua` in `node_modules` | npm's `latest` |
| cua, same computer | `cua --version` of the CLI the update installs (`~/.local/bin/cua`, `%LOCALAPPDATA%\Programs\cua\bin\cua.exe` on Windows), else of `cua` on PATH | The `cli` version in the release manifest the [cua installer](https://cua.ai/install.sh) reads |
| cua, every other computer with a Space | The same, run through that computer's Space. When it can't be read, the tab says so and the row has no Update button | Same |

A Space's `cua-spacesd` version (shown on the Connections tab) isn't used here: it's a different number from cua's and stays at what the last handshake saw.

Only computers count: Spaces Cua lists as `direct:` or `relay:`. Sandboxes get their cua from their image, so they aren't listed. A newer release gets an Update button, and Update all runs every update at once.

- **Pi or the cua SDK** runs `pnpm update --latest` on those packages (every `@earendil-works/*` dependency for Pi), then `pnpm check`. When the check passes, `restart.py` restarts cua-bot, and the page reconnects once it's back. When the update or the check fails, `package.json` and `pnpm-lock.yaml` go back to how they were, `pnpm install` puts `node_modules` back, and the row shows the error. pnpm's one-day minimum release age still applies, so a release from today can stay listed as newer.
- **cua** runs the official installer for the CLI only (`install.sh --cli-only --yes`, or `install.ps1 -CliOnly -Yes` on Windows). It then runs `cua host setup` again with the runner, name and direct address from that computer's `~/.cua/host/config.json`. That installs the matching `cua-spacesd` and restarts the host service. A Mac whose runner is `app-helper` (moved with `cua host migrate`) runs the service inside the Cua Spaces app instead, so `cua host setup` changes nothing there and only the CLI updates; the app updates the service itself. On the computer cua-bot runs on, this runs there directly. Elsewhere it runs through that computer's Space, the same way `space_bash` does. The script runs outside the host service, so the restart doesn't end it: `systemd-run`, `setsid` or Perl's `setsid` on macOS and Linux, a WMI-created process on Windows. It writes its progress to `~/.cua/cua-bot-update.log` on that computer, and the row says Updating… until the log's last line says done or failed. The Cua Spaces desktop app updates itself and isn't touched.

## Notifications

The page asks for notification permission on your first click or key press in a browser that hasn't answered yet. Browsers show the prompt only after a gesture like that, so it can't appear on load. Allow it. If you dismissed the prompt, click Turn on notifications in the chat header. From then on a browser notification pops up for every `send_message` (titled with the bot's name, first 500 characters of the message) and every approval card. It pops up even with every cua-bot tab closed, as long as the browser runs, and even while you look at that chat. Clicking one opens the chat of the bot that sent it, in the tab you already have open if there is one.

This is Web Push through the browser's push service (FCM for Chrome), so the bot needs internet access. Cua's own `notify_user` tool is turned off for the bots for now (`DISABLED` in [src/cua-mcp.ts](../src/cua-mcp.ts)).
