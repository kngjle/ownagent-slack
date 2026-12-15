# ownagent-slack

A Slack extension for [`ownagent`](https://github.com/kngjle/ownagent). It puts a Slack bot in
front of your agent: an `@mention` or a direct message becomes one agent turn, and the answer is
posted back into the same Slack thread. The agent can also post to Slack on its own with the
`slack_post_message` tool.

The package is an `OwnExtension` — pi-durable's `Extension` plus the settings an owner fills in the
Extensions drawer, an `onConfig()` hook that hands those settings to the extension, and an HTTP
route under `/ext/slack`. It uses only Web Standards (`fetch`, `Request`, `Response`,
`crypto.subtle`), so the same source bundles into a Cloudflare Worker and into the Node server.

## What it brings

| Piece | What it does |
|---|---|
| `POST /ext/slack/events` | Slack's Events API endpoint. Verifies Slack's signature, answers `url_verification`, ignores retries and bot messages, and turns an `app_mention` or a DM into `ctx.run()`. |
| `slack_post_message` tool | `{ channel, text, thread_ts? }` — post as the bot, with a clear error when no token is saved. |
| `onConfig()` hook | `ownagent` calls it with the saved settings right before it installs the tools and again whenever the owner saves, so the tool knows the token from the moment the extension is on — no request to `/ext/slack/events` needed. |
| Settings | `botToken` (Slack's `SLACK_BOT_TOKEN`, `xoxb-…`) and `signingSecret` (`SLACK_SIGNING_SECRET`), both secret: `GET /extensions` says only whether one is saved. |

## Bundle it into an agent

```bash
# a new agent
ownagent create mybot --target gcp --ext ownagent-slack

# an existing one
ownagent upgrade mybot --target gcp --ext ownagent-slack

# from a checkout of this package
ownagent create mybot --target gcp --ext /path/to/ownagent-slack
```

`--ext` bundles the extension around the deployment's own runtime, so the target machine installs
nothing. A later `upgrade` without `--ext` drops it again. Requires Node 22.18 or newer (the entry
point is TypeScript, which `--ext` bundles).

## Set up the Slack app

1. <https://api.slack.com/apps> → **Create New App** → **From scratch**, and pick the workspace.
2. **OAuth & Permissions** → **Scopes** → **Bot Token Scopes**:
   - `app_mentions:read` — see `@mentions`
   - `chat:write` — post messages
   - `im:history` — see direct messages
3. **Basic Information** → **App Credentials** → copy the **Signing Secret**.
4. Open the agent's web UI → **Extensions** → the **Slack** row → paste the **Signing Secret** → **Save**.
   Do this *before* step 5: Slack calls the Request URL the moment you save it, and the agent answers
   `503` while no signing secret is saved.
5. **Event Subscriptions** → **Enable Events** → **Request URL**:

   ```
   https://<your-agent-url>/ext/slack/events
   ```

   Slack sends a `url_verification` request and shows **Verified** when the challenge comes back.
   Then under **Subscribe to bot events** add `app_mention` and `message.im`, and **Save Changes**.
6. **Install App** → **Install to Workspace** → copy the **Bot User OAuth Token** (`xoxb-…`).
7. Back in the agent's **Extensions** drawer → paste the **Bot Token (xoxb-...)** → **Save**.
   The agent hands the new settings to the extension as it saves, so the tool can post right away.
8. In Slack, invite the bot to a channel (`/invite @yourbot`) and mention it, or send it a direct
   message.

The settings end up in the agent's own database (Durable Object SQLite, the server's SQLite file, or
Firestore), so they survive a restart and travel with `/_export` · `/_import` when the agent moves.
They are ordinary settings fields, named `botToken` and `signingSecret` in the API; the drawer labels
them with Slack's own names.

## How a message is handled

1. **Signature.** `X-Slack-Signature` is checked as HMAC-SHA256 over `v0:<timestamp>:<body>` with
   the signing secret, over the exact bytes received. A timestamp more than **five minutes** from
   now is refused (`401`), which stops a replayed request. No signing secret saved → `503`.
2. **Retries.** Slack repeats a delivery it thinks failed. A request with `X-Slack-Retry-Num` ends
   with `200` and does nothing, because the first delivery is still running.
3. **What counts as a question.** An `app_mention`, or a `message` with `channel_type: "im"`. A
   message with `bot_id` (including the bot's own), a `subtype` (edits, joins, channel notices), or
   no text left after the leading `<@BOT>` tag is stripped is ignored with `200`.
4. **Thread.** Every Slack conversation maps to one ownagent thread:
   `slack-<channel>-<thread_ts or ts>`. A channel mention and the replies under it share a thread; a
   DM has one thread per message.
5. **Answer.** Slack gets `200` immediately (Slack retries after 3 seconds otherwise). The agent's
   turn and the reply then run in `ctx.waitUntil()`: `ctx.run({ threadId, message })` and, when it
   answered, `chat.postMessage` into the same Slack thread. An `unanswered` run posts a short
   notice with pi's reason instead of silence.

The route is **not** behind `AUTH_TOKEN`: a webhook sender cannot carry the owner's token, so the
extension verifies its own caller. An unknown name is `404`, a switched-off extension is `503`.

## The tool

`slack_post_message`

```json
{ "channel": "C0123456789", "text": "배포 끝났습니다.", "thread_ts": "1699999999.000100" }
```

- `channel` — a channel ID (`C…`), a DM channel ID (`D…`), or a user ID (`U…`).
- `text` — Slack mrkdwn; clipped below Slack's 40,000-character limit.
- `thread_ts` — optional; answers inside that thread.

Without a saved bot token the tool returns an error result naming the missing setting. Slack's own
error (`not_in_channel`, `channel_not_found`, …) comes back as the error text.

## Local development

```bash
npm install
npm test          # node --test: signature, routes, events, tool
npm run typecheck # tsc --noEmit
```

## Notes and limits

- Text only: files and images are not uploaded or downloaded.
- One bot token and one signing secret per agent (one Slack app installation).
- Settings reach the tools through `onConfig()`: `ownagent` calls it when it installs the
  extension's tools (a start-up restore, or the switch turned on) and again after the owner saves,
  and the extension keeps them in memory for `slack_post_message`. A signed request also refreshes
  them from its `ctx.config`, and a host that already knows the settings can push them with
  `setSlackConfig({ botToken, signingSecret })`.
- The agent answers in the channel it was addressed in; it does not start conversations with people
  who have not written to it.
