/**
 * ownagent-slack — a Slack extension for `ownagent`.
 *
 * It is an `Extension`: pi-durable's `Extension` (imported here as
 * `PiExtension`) plus the two things `ownagent` adds — the settings its owner
 * fills in the Extensions drawer, and an HTTP route under `/ext/<name>`.
 * Everything here is Web Standard (`fetch`, `Request`, `Response`,
 * `crypto.subtle`), so the same module bundles into a Cloudflare Worker and
 * into the Node server.
 *
 * What it does:
 *
 * - `POST /ext/slack/events` — Slack's Events API endpoint. It verifies
 *   Slack's request signature (HMAC-SHA256 over `v0:<timestamp>:<body>`, five
 *   minutes of tolerance), answers `url_verification`, drops Slack retries and
 *   bot messages, and for an `app_mention` or a direct message hands the text
 *   to `ctx.run()` on a thread named after the Slack conversation. The answer
 *   (or a short notice when the agent could not answer) is posted back into the
 *   same Slack thread from `ctx.waitUntil()`.
 * - `slack_post_message` — a tool so the agent can post to Slack first, for
 *   example to a channel the owner names in a chat.
 *
 * Settings: `botToken` (`xoxb-…`) and `signingSecret`, both secret, so
 * `GET /extensions` only says whether one is saved. `ownagent` hands them to
 * each call on the object it already passes — `api.config` in
 * `slack_post_message`'s `execute()`, `ctx.config` in the route — read from the
 * agent's database at that moment. So there is no copy here to keep in step:
 * a token saved a second ago is the one the next call runs on.
 */
import type {
	Agent,
	Extension as PiExtension,
	PromptInput as PiPromptInput,
	PromptSection as PiPromptSection,
	ToolExecutionApi,
	ToolRegistration
} from "@earendil-works/pi-durable";

// ── The contract with ownagent ────────────────────────────────────────────
// ownagent's `src/agent/extensions.ts` declares these; they are repeated here
// (type-only) so the package needs no runtime dependency on ownagent. The
// settings arrive on the object each hook is already handed — `api.config` in
// a tool's `execute()`, `input.config` in a section's `render()`, `ctx.config`
// in `fetch` — and ownagent reads them from the store on every call, so there is
// no hook to be told of a change and nothing cached between calls.

/** One setting the extension asks its owner for, shown in the Extensions drawer. */
export interface ExtensionConfigField {
	/** The key the value is stored and read under. */
	readonly key: string;
	/** What the drawer calls it. */
	readonly label?: string;
	/** A password-like value the agent keeps but never sends back to the drawer. */
	readonly secret?: boolean;
	/** A hint for an empty input. */
	readonly placeholder?: string;
}

/** How `ctx.run()` ended: the thread's answer, or why there was none. */
export interface ExtensionRunResult {
	readonly threadId: string;
	readonly status: "done" | "unanswered";
	/** The answer's text; `""` for an unanswered run. */
	readonly text: string;
	/** pi's reason for an unanswered run, such as `model_error`. */
	readonly reason?: string;
	/** The model the turn ran on. */
	readonly model?: string;
}

/** `ToolRegistration["execute"]`'s parameters, so the `api` one can be narrowed. */
type ToolExecute = ToolRegistration["execute"];
/** pi-durable `PromptSection`'s `render` parameters, so the `input` one can be narrowed. */
type SectionRender = PiPromptSection["render"];

/**
 * A conversation's agent as an extension sees it: pi-durable's `Agent`, and
 * where the agent answers (`url`) — the origin the last request past the token
 * gate reached it on, absent until one has arrived.
 */
export interface AgentSnapshot extends Agent<ToolRegistration<any>> {
	readonly url?: string;
}

/**
 * The `api` a tool's `execute()` is handed: pi-durable's `ToolExecutionApi`,
 * with this extension's saved settings as `config` and an `agent()` that answers
 * with an `AgentSnapshot` — the agent, and where it is.
 */
export interface ToolApi extends ToolExecutionApi {
	/** The saved settings, secrets included, read at the moment of the call (`{}` when none are declared). */
	readonly config: Readonly<Record<string, string>>;
	agent(context: Parameters<ToolExecute>[2]): Promise<AgentSnapshot>;
}

/** A tool that reads the saved settings as `api.config`, at the moment of its call. */
export type Tool = Omit<ToolRegistration, "execute"> & {
	execute(
		args: Parameters<ToolExecute>[0],
		api: ToolApi,
		context: Parameters<ToolExecute>[2]
	): ReturnType<ToolExecute>;
};

/**
 * The `input` a section's `render()` is handed: pi-durable's `PromptInput`
 * (`PiPromptInput`), whose `agent` is an `AgentSnapshot` and which adds the saved
 * settings as `config`.
 */
export type PromptInput = Omit<PiPromptInput, "agent"> & {
	readonly agent: AgentSnapshot;
	readonly config: Readonly<Record<string, string>>;
};

/** A section that reads the saved settings as `input.config`, at the moment of its render. */
export type PromptSection = Omit<PiPromptSection, "render"> & {
	render(
		input: PromptInput,
		context: Parameters<SectionRender>[1]
	): ReturnType<SectionRender>;
};

/** What an extension's `fetch` gets for one request under `/ext/<name>`. */
export interface ExtensionHttpContext {
	/** The path after `/ext/<name>`: `""`, `"/events"`. */
	readonly subpath: string;
	/** Put a message on a thread and wait for the answer. */
	run(input: { threadId: string; message: string; model?: string }): Promise<ExtensionRunResult>;
	/** Hand background work to the runtime, after the response is sent. */
	waitUntil(promise: Promise<unknown>): void;
	/** The saved settings, secrets included, read at the moment of the request (`{}` when none are declared). */
	readonly config: Readonly<Record<string, string>>;
}

/**
 * ownagent's `Extension`: pi-durable's `Extension` (`PiExtension`) plus the
 * settings its owner fills in the drawer, the tools and sections that read them,
 * and the HTTP routes under `/ext/<name>`.
 */
export interface Extension extends PiExtension {
	readonly config?: readonly ExtensionConfigField[];
	readonly tools?: readonly Tool[];
	readonly sections?: readonly PromptSection[];
	fetch?: (request: Request, context: ExtensionHttpContext) => Promise<Response> | Response;
}

// ── Settings ──────────────────────────────────────────────────────────────

/** The settings the Extensions drawer asks for. */
export const SLACK_CONFIG_FIELDS: readonly ExtensionConfigField[] = [
	{ key: "botToken", label: "Bot Token (xoxb-...)", secret: true, placeholder: "xoxb-..." },
	{ key: "signingSecret", label: "Signing Secret", secret: true, placeholder: "..." }
];

// ── Slack's request signature ─────────────────────────────────────────────

/** Slack's rule: a request older or newer than five minutes is a replay. */
export const REPLAY_WINDOW_SECONDS = 300;
const SIGNATURE_VERSION = "v0";
const SLACK_API_BASE = "https://slack.com/api";
/** Slack truncates a message past 40,000 characters; keep a margin. */
const MAX_MESSAGE_CHARS = 39_000;

const encoder = new TextEncoder();

/** Hex, lower-case, the way Slack prints a signature. */
function hex(bytes: ArrayBuffer): string {
	let text = "";
	for (const byte of new Uint8Array(bytes)) text += byte.toString(16).padStart(2, "0");
	return text;
}

/** HMAC-SHA256 of `message` under `secret`, as lower-case hex. */
async function hmacHex(secret: string, message: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/** Compare two strings without letting the first difference change the time taken. */
function timingSafeEqual(left: string, right: string): boolean {
	if (left.length !== right.length) return false;
	let difference = 0;
	for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
	return difference === 0;
}

export interface SlackSignatureInput {
	/** The app's Signing Secret. */
	readonly secret: string;
	/** The request body exactly as it arrived, as text. */
	readonly body: string;
	/** `X-Slack-Signature`, such as `v0=…`. */
	readonly signature: string | null;
	/** `X-Slack-Request-Timestamp`, in seconds. */
	readonly timestamp: string | null;
	/** The current time in seconds; defaults to now. */
	readonly nowSeconds?: number;
}

export type SlackSignatureVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Check Slack's `X-Slack-Signature` over `v0:<timestamp>:<body>`, and refuse a
 * timestamp more than five minutes from now (a replayed request).
 */
export async function verifySlackSignature(input: SlackSignatureInput): Promise<SlackSignatureVerdict> {
	if (input.secret === "") return { ok: false, reason: "no signing secret" };
	if (input.signature === null || input.signature === "") return { ok: false, reason: "missing X-Slack-Signature" };
	if (input.timestamp === null || input.timestamp === "") return { ok: false, reason: "missing X-Slack-Request-Timestamp" };
	if (!/^\d{1,15}$/.test(input.timestamp)) return { ok: false, reason: "X-Slack-Request-Timestamp is not a Unix time" };
	const timestamp = Number(input.timestamp);
	const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
	if (Math.abs(nowSeconds - timestamp) > REPLAY_WINDOW_SECONDS) {
		return { ok: false, reason: `timestamp is outside the ${REPLAY_WINDOW_SECONDS}s replay window` };
	}
	const expected = `${SIGNATURE_VERSION}=${await hmacHex(input.secret, `${SIGNATURE_VERSION}:${input.timestamp}:${input.body}`)}`;
	if (!timingSafeEqual(expected, input.signature)) return { ok: false, reason: "signature mismatch" };
	return { ok: true };
}

// ── The Slack Web API ─────────────────────────────────────────────────────

/** A `fetch` the extension can be given; defaults to the global one. */
export type SlackFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface SlackPostMessageInput {
	/** The bot token (`xoxb-…`). */
	readonly token: string;
	/** A channel ID (`C…`), a DM channel ID (`D…`), or a user ID (`U…`). */
	readonly channel: string;
	/** The message text, in Slack's mrkdwn. */
	readonly text: string;
	/** The `ts` of a parent message, to answer in its thread. */
	readonly threadTs?: string;
	/** The API base; defaults to `https://slack.com/api`. */
	readonly apiBase?: string;
	/** Where the request goes; defaults to the global `fetch`. */
	readonly fetch?: SlackFetch;
}

/** What `chat.postMessage` answers: the message's `ts` and its channel. */
export interface SlackPostedMessage {
	readonly ts: string;
	readonly channel: string;
}

function jsonAnswer(value: unknown): { ok: unknown; error: unknown; ts: unknown; channel: unknown } {
	if (typeof value !== "object" || value === null) return { ok: undefined, error: undefined, ts: undefined, channel: undefined };
	const record = value as Record<string, unknown>;
	return { ok: record.ok, error: record.error, ts: record.ts, channel: record.channel };
}

/**
 * `chat.postMessage`, the one Slack call this extension makes. Throws with
 * Slack's own error code when the API answers `ok: false`, and with a clear
 * message when no bot token is saved.
 */
export async function postSlackMessage(input: SlackPostMessageInput): Promise<SlackPostedMessage> {
	const token = input.token.trim();
	if (token === "") {
		throw new Error("The Slack Bot Token is not set. Save it in the agent's Extensions drawer (Slack → Bot Token).");
	}
	const apiBase = (input.apiBase ?? SLACK_API_BASE).replace(/\/+$/, "");
	const body: Record<string, string> = { channel: input.channel, text: clipText(input.text) };
	if (input.threadTs !== undefined && input.threadTs !== "") body.thread_ts = input.threadTs;
	const call: SlackFetch = input.fetch ?? ((url, init) => globalThis.fetch(url, init));
	const response = await call(`${apiBase}/chat.postMessage`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			Authorization: `Bearer ${token}`
		},
		body: JSON.stringify(body)
	});
	const answer = jsonAnswer(await response.json().catch(() => undefined));
	if (answer.ok !== true) {
		const reason = typeof answer.error === "string" ? answer.error : `HTTP ${response.status}`;
		throw new Error(`Slack chat.postMessage failed: ${reason}`);
	}
	return {
		ts: typeof answer.ts === "string" ? answer.ts : "",
		channel: typeof answer.channel === "string" ? answer.channel : input.channel
	};
}

/** Slack's own limit with a margin, so a long answer is not cut off by Slack. */
function clipText(text: string): string {
	return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…` : text;
}

// ── Slack events ──────────────────────────────────────────────────────────

/** The fields of a Slack event this extension reads. */
interface SlackEventLike {
	readonly type?: unknown;
	readonly channel?: unknown;
	readonly channel_type?: unknown;
	readonly text?: unknown;
	readonly ts?: unknown;
	readonly thread_ts?: unknown;
	readonly bot_id?: unknown;
	readonly subtype?: unknown;
}

/** One question from Slack, mapped onto a thread. */
export interface SlackMessage {
	/** The channel to answer in. */
	readonly channel: string;
	/** The `ts` that names the thread: the parent's, or the message's own. */
	readonly threadTs: string;
	/** The text with the leading `<@BOT>` mention taken off. */
	readonly text: string;
}

/**
 * Strips the mention tag Slack puts in front of a question (`<@U123> hi`).
 * Only the leading one: a later `<@…>` is someone the asker wants the agent
 * to address, and it stays.
 */
export function stripLeadingMention(text: string): string {
	return text.replace(/^\s*<@[^>]+>/, "");
}

/** Whether the event is a bot, an edit, a join, or anything but a person talking to us. */
function isBotOrSystemMessage(event: SlackEventLike): boolean {
	if (event.bot_id !== undefined && event.bot_id !== null && event.bot_id !== "") return true;
	// `subtype` is set for edits, joins, topic changes, and other system notices.
	if (event.subtype !== undefined && event.subtype !== null && event.subtype !== "") return true;
	return false;
}

/**
 * The question an event carries, or `undefined` for an event that is not one:
 * an `app_mention`, or a direct message; not from a bot; text left after the
 * mention is stripped.
 */
export function slackMessageOf(event: unknown): SlackMessage | undefined {
	if (typeof event !== "object" || event === null) return undefined;
	const candidate = event as SlackEventLike;
	if (typeof candidate.channel !== "string" || candidate.channel === "") return undefined;
	if (typeof candidate.ts !== "string" || candidate.ts === "") return undefined;
	if (isBotOrSystemMessage(candidate)) return undefined;
	const type = candidate.type;
	const isMention = type === "app_mention";
	const isDirectMessage = type === "message" && candidate.channel_type === "im";
	if (!isMention && !isDirectMessage) return undefined;
	if (typeof candidate.text !== "string") return undefined;
	const text = stripLeadingMention(candidate.text).trim();
	if (text === "") return undefined;
	const threadTs = typeof candidate.thread_ts === "string" && candidate.thread_ts !== "" ? candidate.thread_ts : candidate.ts;
	return { channel: candidate.channel, threadTs, text };
}

/** The thread a Slack conversation maps to: one thread per channel and thread. */
export function threadIdFor(message: SlackMessage): string {
	return `slack-${message.channel}-${message.threadTs}`;
}

// ── The HTTP route ────────────────────────────────────────────────────────

/** Everything the route needs from outside; the tests hand in their own. */
export interface SlackRouteDeps {
	readonly fetch: SlackFetch;
	readonly now: () => number;
	readonly apiBase: string;
	/** ownagent's `ctx.run`. */
	readonly run: (input: { threadId: string; message: string; model?: string }) => Promise<ExtensionRunResult>;
}

function jsonError(status: number, error: string): Response {
	return Response.json({ error }, { status });
}

/** Slack only needs a 200; an empty body says we took it. */
function accepted(): Response {
	return new Response(null, { status: 200 });
}

/**
 * Answer `POST /ext/slack/events`.
 *
 * The order is the one Slack's retries and our signature check need: the
 * signature is over the bytes that arrived, so the body is read first and
 * judged before anything else. Only then does a retried delivery end quietly,
 * because our own first delivery is still running.
 */
export async function handleSlackRequest(
	request: Request,
	context: ExtensionHttpContext,
	deps: SlackRouteDeps
): Promise<Response> {
	if (request.method !== "POST") return jsonError(405, "Slack sends events with POST");
	if (context.subpath !== "" && context.subpath !== "/events") {
		return jsonError(404, `no route at /ext/slack${context.subpath}; the Events API URL is /ext/slack/events`);
	}

	// The settings ownagent read for this request: the signing secret to verify
	// Slack with, and the bot token the answer is posted with.
	const config = context.config;

	const body = await request.text();
	const signingSecret = (config.signingSecret ?? "").trim();
	if (signingSecret === "") {
		return jsonError(503, "The Slack Signing Secret is not set. Save it in the agent's Extensions drawer (Slack → Signing Secret).");
	}

	const verdict = await verifySlackSignature({
		secret: signingSecret,
		body,
		signature: request.headers.get("x-slack-signature"),
		timestamp: request.headers.get("x-slack-request-timestamp"),
		nowSeconds: Math.floor(deps.now() / 1000)
	});
	if (!verdict.ok) return jsonError(401, `Slack signature check failed: ${verdict.reason}`);

	// Slack repeats a delivery it thinks went unanswered. The first request is
	// already running its answer, so a repeat must not start a second run.
	if (request.headers.get("x-slack-retry-num") !== null) return accepted();

	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		return jsonError(400, "the body is not JSON");
	}
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
		return jsonError(400, "the body is not a Slack request");
	}
	const envelope = payload as { type?: unknown; challenge?: unknown; event?: unknown };

	if (envelope.type === "url_verification") {
		if (typeof envelope.challenge !== "string") return jsonError(400, "url_verification without a challenge");
		return Response.json({ challenge: envelope.challenge });
	}

	if (envelope.type !== "event_callback") return accepted();

	const message = slackMessageOf(envelope.event);
	if (message === undefined) return accepted();

	// Answer Slack first; the agent's turn and the reply run behind it.
	context.waitUntil(
		answerInSlack(message, config, deps).catch((error: unknown) => {
			console.error("ownagent-slack: the reply failed:", error);
		})
	);
	return accepted();
}

/** Run the agent on the Slack thread and post what it answers. */
async function answerInSlack(message: SlackMessage, config: Readonly<Record<string, string>>, deps: SlackRouteDeps): Promise<void> {
	const threadId = threadIdFor(message);
	let result: ExtensionRunResult;
	try {
		result = await deps.run({ threadId, message: message.text });
	} catch (error) {
		result = { threadId, status: "unanswered", text: "", reason: error instanceof Error ? error.message : String(error) };
	}
	const token = (config.botToken ?? "").trim();
	const base = { token, channel: message.channel, threadTs: message.threadTs, apiBase: deps.apiBase, fetch: deps.fetch };
	if (result.status === "done") {
		const answer = (result.text ?? "").trim();
		// An empty answer is no answer: posting a blank message would only confuse.
		if (answer === "") return;
		await postSlackMessage({ ...base, text: answer });
		return;
	}
	const reason = result.reason === undefined || result.reason === "" ? "" : ` (${result.reason})`;
	await postSlackMessage({ ...base, text: `:warning: The agent could not answer this message${reason}. Please try again.` });
}

// ── The tool ──────────────────────────────────────────────────────────────

/** What a tool hands back, in the shape pi-durable calls a tool result. */
export interface SlackToolResult {
	output: { type: "text"; text: string }[];
	isError?: boolean;
	details?: Record<string, string>;
}

function failed(text: string): SlackToolResult {
	return { output: [{ type: "text", text }], isError: true };
}

/**
 * `slack_post_message`: the agent posts to Slack itself, rather than only
 * answering a message someone sent. The token is the one ownagent hands this
 * call as `api.config.botToken` — the settings as they are saved at that
 * moment, so a token saved a second ago is the one this call uses.
 */
export function slackPostMessageTool(options: { readonly fetch?: SlackFetch; readonly apiBase?: string } = {}): Tool {
	return {
		name: "slack_post_message",
		description:
			"Post a message to Slack as this agent's bot. Use the channel ID from a Slack event (such as C0123456789 or D0123456789); pass thread_ts to reply in a thread. Requires the Slack Bot Token in the agent's settings.",
		parameters: {
			type: "object",
			properties: {
				channel: { type: "string", description: "Slack channel ID (C…), DM channel ID (D…), or user ID (U…) to post to." },
				text: { type: "string", description: "The message text, in Slack's mrkdwn." },
				thread_ts: { type: "string", description: "The ts of the parent message, to answer in its thread." }
			},
			required: ["channel", "text"],
			additionalProperties: false
		},
		async execute(args, api): Promise<SlackToolResult> {
			const input = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
			const channel = typeof input.channel === "string" ? input.channel.trim() : "";
			const text = typeof input.text === "string" ? input.text.trim() : "";
			const threadTs = typeof input.thread_ts === "string" && input.thread_ts.trim() !== "" ? input.thread_ts.trim() : undefined;
			if (channel === "") return failed("slack_post_message needs a channel: a Slack channel ID such as C0123456789.");
			if (text === "") return failed("slack_post_message needs the text to post.");
			const botToken = (api.config.botToken ?? "").trim();
			if (botToken === "") {
				return failed("The Slack Bot Token is not set. Save it in the agent's Extensions drawer (Slack → Bot Token).");
			}
			try {
				const posted = await postSlackMessage({
					token: botToken,
					channel,
					text,
					...(threadTs === undefined ? {} : { threadTs }),
					...(options.apiBase === undefined ? {} : { apiBase: options.apiBase }),
					...(options.fetch === undefined ? {} : { fetch: options.fetch })
				});
				const where = posted.channel === "" ? channel : posted.channel;
				return {
					output: [{ type: "text", text: `Posted to ${where}${threadTs === undefined ? "" : ` in thread ${threadTs}`}${posted.ts === "" ? "" : ` (ts ${posted.ts})`}.` }],
					details: { channel: where, ts: posted.ts }
				};
			} catch (error) {
				return failed(error instanceof Error ? error.message : String(error));
			}
		}
	};
}

// ── The extension ─────────────────────────────────────────────────────────

export interface SlackExtensionOptions {
	/** Where the Slack API calls go; defaults to the global `fetch`. */
	readonly fetch?: SlackFetch;
	/** The clock in milliseconds; defaults to `Date.now`. */
	readonly now?: () => number;
	/** The Slack Web API base; defaults to `https://slack.com/api`. */
	readonly apiBase?: string;
}

/**
 * The Slack extension: the settings, the route at `/ext/slack/events`, and
 * `slack_post_message`. It holds no state: every call is handed its settings
 * (`api.config`, `ctx.config`), read fresh by ownagent.
 */
export function createSlackExtension(options: SlackExtensionOptions = {}): Extension {
	const now = options.now ?? (() => Date.now());
	const apiBase = options.apiBase ?? SLACK_API_BASE;
	const callFetch: SlackFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
	const tools = [slackPostMessageTool({ fetch: callFetch, apiBase })];
	return {
		name: "slack",
		config: SLACK_CONFIG_FIELDS,
		tools,
		fetch: (request, context) =>
			handleSlackRequest(request, context, { fetch: callFetch, now, apiBase, run: (input) => context.run(input) })
	};
}

/** The extension as `--ext` bundles it: a `default` export with `name`. */
export default createSlackExtension();
