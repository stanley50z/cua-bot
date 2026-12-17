# HTTP API

[Back to README](../README.md)

One server on `127.0.0.1:43142` (`CUABOT_PORT` changes the port), loopback only, no login. Routes live in [src/web.ts](../src/web.ts).

Every route answers 403 when the `Host` header isn't `127.0.0.1`, `localhost`, `[::1]` or a name in `CUABOT_ALLOWED_HOSTS`, or when an `Origin` header names any other origin. An allowed name must come with an `https://` origin, because it's an HTTPS proxy. This stops other sites open in your browser from calling the API. Local clients such as `say.py` and `curl` send no `Origin` and pass.

## Plain text

| Route | Does |
| --- | --- |
| `POST /say` | Plain text in, plain text out, on the main bot. Waits for the reply. |

The server negotiates gzip or Brotli for text and JSON. The portal revalidates the page with an ETag and uses content hashes to cache its scripts. Proxies should pass chat events and video through without buffering.

## Voice to text

| Route | Does |
| --- | --- |
| `GET /api/voice` | Returns `{"enabled":false}` by default. |
| `PUT /api/voice` | Saves `{"enabled":true}` or `{"enabled":false}` for the host and returns the new setting. |
| `POST /api/voice` | Takes a 16 kHz mono 16-bit PCM WAV as `audio/wav`. Returns `{text, cleanupFailed}` from [Handy](https://github.com/stanley50z/Handy/tree/custom). Returns 403 when disabled. |

Transcription alone never sends a chat message. The portal uses `POST /api/chat` to submit the finished prompt.

## Chat

Code: [src/chat.ts](../src/chat.ts).

Every `/api/chat*` route takes `?bot=<id>`, or a `bot` field in the POST body. Without one, it's the main bot's chat. `?topic=<id>`, or a `topic` field, picks one of a bot's topics instead ([Topics](#topics)). A topic's `GET /api/chat` shows only its own thread, and its first page also carries `messages`, the main-chat messages in the topic. A topic's event stream and computer pane are its bot's.

| Route | Does |
| --- | --- |
| `GET /api/chat` | Pages the transcript. A failed login refresh adds `errorTitle` to the assistant item and keeps the provider's detail in `error`. While waiting for sign-in, `live.loginRequired` names the provider and `live.queued` lists the owner's pending messages with their submission IDs. The event stream carries the same live state. |
| `POST /api/chat` | `{"text", "images"?, "whenBusy"?}` sends a message without waiting for the answer. While the bot is busy, `"steer"` (the default) joins the current turn after the running tool round and ends a running `computer_use` call once its child's action in progress returns, and `"followUp"` waits for the turn to end. Text or an image is required. |
| `GET /api/chat/image?entry=<id>&index=<n>` | Serves back one of the owner's images. |
| `POST /api/chat/react` | `{"entryId", "emoji", "on"}` turns the owner's reaction to a reply on or off. Either change starts a turn, or queues behind the current one. |
| `POST /api/chat/stop` | Stops the current turn. |
| `GET /api/chat/events` | Server-sent events: the live reply, running tools, new messages, the bot list and the topic list whenever they change, the computer pane of the bot and its topics, and a `control` event (`space`, the id of the Space on the live screen; `owner`; `driving`; `here`, true when that Space is the desktop of the computer the page's browser runs on) when the screen moves to another Space, control of it changes, or a bot's computer task starts or ends there. |
| `GET /api/chat/computer` | The computer pane: Space name, newest screenshot, steps of the latest computer-use run ([src/computer-view.ts](../src/computer-view.ts)). |

The portal uses `GET /api/chat?turns=3` to read enough pages for three visible turns in one request. The optional flags `tools`, `botTalk` and `routineRuns` tell the server what the browser displays. The response keeps hidden items and includes a `before` cursor for the next page. Without `turns`, the server returns a single page.

`GET /api/chat/events?deltas` starts each connection with a full `live` event. When only the end of the reply grows, the server sends `{"type":"partial","append":"…"}`. Append the text to `live.partial` until the next full snapshot replaces it.

`images` are the owner's pasted images as `[{"data": <base64>, "mimeType"}]`. pi-durable's Photon processor fits them to the model's limits.

## Bots

Code: [src/bots.ts](../src/bots.ts).

| Route | Does |
| --- | --- |
| `GET /api/bots` | Lists every bot. Add `?topics` to include the topic list. |
| `POST /api/bots` | `{name, instructions, avatar, model, thinkingLevel}` adds one. `instructions` becomes its agent file; without `avatar`, `model` or `thinkingLevel` it gets the default. `model` is `provider/model` and needs a key or sign-in. |
| `PUT /api/bots/<id>` | Edits one. An edit without `avatar`, `model` or `thinkingLevel` keeps it; `null` goes back to the default. |
| `DELETE /api/bots/<id>` | Stops a bot and removes it. Its transcript stays in the database. |

Each listed bot carries:

| Field | Meaning |
| --- | --- |
| `preview` | Its newest message to or from the owner |
| `botPreview` | Its newest message from another bot |
| `folder`, `file` | Paths of its folder and agent file |
| `avatar` | The avatar to draw |
| `defaultAvatar` | The avatar it gets without a pick |
| `model`, `thinkingLevel` | Its own model and effort, present only while it overrides the default |
| `activeModel` | The id of the model it runs on, for the chat header |

It also says whether the bot is working.

## Topics

Code: [src/topics.ts](../src/topics.ts), [How it works](architecture.md#topics).

| Route | Does |
| --- | --- |
| `GET /api/topics` | Lists every bot's topics, open and closed, oldest first. |
| `POST /api/topics` | `{bot, name, entry?}` opens a topic of that bot. `entry`, a main-chat message's entry id, goes in it first. |
| `PUT /api/topics/<id>` | `{name}` renames it. |
| `POST /api/topics/<id>/assign` | `{entry}` puts a main-chat message in it, taking it out of any other topic. A closed topic refuses. |
| `POST /api/topics/<id>/close` | Closes it. Its bot then writes the outcome line in the main chat. |
| `POST /api/topics/<id>/reopen` | Reopens it. |

Each answers with `{topic}`. A listed topic carries its `id`, `bot`, `name`, `by` (`owner` or `bot`), `createdAt`, `messages` (the main-chat entry ids in it), `closed` (`{by, at, outcome}`, once it closed), `busy`, `replies` (the messages in its thread) and `last` (the newest, `{text, at, from}`).

## Computer

| Route | Does |
| --- | --- |
| `GET /shots/<name>.png` | Serves a computer-use screenshot. |
| `GET /sent/<name>` | Serves an image a bot sent with `send_message`, from `data/sent/`. Chat items of kind `sent-images` name them. |
| `GET /api/computer/live` | Streams the Space's screen as H.264 ([src/live-screen.ts](../src/live-screen.ts)). |
| `POST /api/computer/control` | `{"owner": true}` gives the owner control of the Space's screen; `{"owner": false}` hands it back ([src/screen-control.ts](../src/screen-control.ts)). |
| `GET /api/computer/spaces` | `{"spaces": [{"id", "name"?}], "shown"}`: every Cua Space and the id of the one on the live screen. |
| `POST /api/computer/space` | `{"space": id}` puts that listed Space on the live screen and hands back the owner's control of the old one. A bot's next `computer_use` task switches it again. |
| `POST /api/computer/input` | `{"events"}` performs the owner's mouse and keyboard on the Space over the live stream's media session, in cua-spacesd's `interactive_input` format. Only while the owner has control. |
| `WebSocket /api/computer/input` | Takes the same JSON batches in order and replies to each with its status code as text. The portal uses POST if the proxy doesn't support WebSocket upgrades. |

## Approvals

Code: [src/approvals.ts](../src/approvals.ts).

| Route | Does |
| --- | --- |
| `GET /api/approvals` | Lists the cards. |
| `POST /api/approvals/<id>/approve` | Runs the call. Optional JSON `{to, subject, body}` edits an email first. |
| `POST /api/approvals/<id>/discard` | Drops it. |
| `GET /api/approvals/settings`, `PUT` with `{autoLabels}` | Whether bots may change your own Gmail labels without a card. |

## Memory, connections, push, general, model

| Route | Does |
| --- | --- |
| `GET /api/memory` | Every fact (`profile`, `log`) with its `tags`, the store's `dir`, and every tag under `tags` as `{slug, name, kind, bots}` ([src/memory.ts](../src/memory.ts)). |
| `POST /api/memory` | `{"fact", "tier", "tags"}` saves a fact under at least one tag. 201 when new; 200 when the text is already in that tier, with these tags added. 400 for a tag that doesn't exist. |
| `POST /api/memory/edit` | `{"fact", "to", "tier"}` rewords the fact whose text matches `fact` in that tier, keeping its date and tags. 400 for an empty or oversized `to`, or one another fact in the tier already has. 404 when nothing matches. |
| `POST /api/memory/retag` | `{"fact", "tier", "tags"}` replaces the fact's tags. An empty list leaves it for no bot. 400 for a tag that doesn't exist. 404 when nothing matches. |
| `POST /api/memory/forget` | `{"fact"}` removes every fact with that text. 404 when nothing matches. |
| `POST /api/memory/tags` | `{"name", "bots"}` makes one of your tags, its slug from the name. 400 when another tag has that slug. |
| `PUT /api/memory/tags/<slug>` | `{"name", "bots"}` sets its name and bots. A new name rewrites its facts. 404 for no such tag. |
| `DELETE /api/memory/tags/<slug>` | Deletes it and takes it off its facts. 404 for no such tag. |
| `GET /api/connections` | Checks this computer, the owner's SSH hosts and the Cua Spaces for the Connections tab ([src/connections.ts](../src/connections.ts)). |
| `GET /api/push` | The Web Push public key ([src/push.ts](../src/push.ts)). |
| `POST /api/push` | Saves a browser's `PushSubscription`. |
| `GET /sw.js` | The service worker that shows the pushes ([src/sw.js](../src/sw.js)). |
| `GET /manifest.webmanifest` | The web app manifest ([src/web-page.ts](../src/web-page.ts)). Its standalone display is what gives a Home Screen icon on iPhone and iPad Web Push. |
| `GET /api/autostart` | `{supported, enabled, where}`: whether `start.py` runs when the owner signs in, and where that is saved ([src/autostart.ts](../src/autostart.ts)). |
| `PUT /api/autostart` | `{"enabled": true}` or `false` adds or removes the sign-in entry and returns the new state. |
| `GET /api/versions` | `{rows, errors, checkedAt}`: one row per version in Settings > General as `{target, machine, here, what, installed, latest, outdated, job}`. `job` is `{state, message, startedAt}` while an update runs or after it ends ([src/updates.ts](../src/updates.ts)). `errors` names each newest-release lookup that failed. |
| `POST /api/versions/update` | `{"targets": [...]}` starts updates for rows' `target`s (`pi`, `cua-sdk`, `cua:here`, `cua:<space id>`) and answers with a fresh check. 400 for an empty or malformed list. 409 for a target that isn't listed or is already updating. A passing `pi` or `cua-sdk` update restarts cua-bot. |
| `GET /api/model` | `{model, thinkingLevel, choices}`: the bots' model as `provider/model`, their reasoning effort, and every model with a key or sign-in with the efforts it supports ([src/model-settings.ts](../src/model-settings.ts)). |
| `PUT /api/model` | `{"model", "thinkingLevel"}` saves both to `.env`, applies them to every bot and returns the new state. An effort the model doesn't support becomes its nearest one. 400 for a model with no key or sign-in. |
