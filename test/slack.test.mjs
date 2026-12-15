#!/usr/bin/env node
// ownagent-slack 시험:  node --test test/*.test.mjs
//  - Slack 서명(HMAC-SHA256)·5분 리플레이 창·잘못된 서명
//  - url_verification 챌린지, 슬랙 재시도(X-Slack-Retry-Num) 무시
//  - 봇 메시지 무시, app_mention·DM 만 처리, 멘션 태그 제거
//  - 즉시 200 + waitUntil 안에서 ctx.run(스레드 매핑) → chat.postMessage 답장
//  - slack_post_message 도구(토큰 없음·정상·Slack 오류)
//  - onConfig 훅: 설정만 받아도 도구가 바로 동작한다
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
	REPLAY_WINDOW_SECONDS,
	SLACK_CONFIG_FIELDS,
	createSlackExtension,
	postSlackMessage,
	setSlackConfig,
	slackConfig,
	slackMessageOf,
	stripLeadingMention,
	verifySlackSignature
} from "../src/index.ts";

const SECRET = "8f742231b10e8888abcd99yyyzzz85a5";
const BOT_TOKEN = "xoxb-test-token";
/** A fixed clock, so a signature can be made and checked at the same second. */
const NOW = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);

/** A `fetch` that records Slack API calls and answers `chat.postMessage`. */
function slackApi() {
	const calls = [];
	const queued = [];
	const fetch = async (url, init = {}) => {
		calls.push({
			url,
			method: init.method,
			headers: init.headers ?? {},
			body: typeof init.body === "string" ? JSON.parse(init.body) : undefined
		});
		const next = queued.shift();
		if (next !== undefined) return next();
		return Response.json({ ok: true, ts: "1700000000.000100", channel: "C-SENT" });
	};
	return {
		fetch,
		calls,
		/** Answer the next call with this response instead of success. */
		respond(factory) {
			queued.push(factory);
		}
	};
}

/** A signed Slack request, as Slack would send it. */
function slackRequest(body, options = {}) {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const timestamp = options.timestamp ?? NOW_SECONDS;
	const signature =
		options.signature ??
		`v0=${createHmac("sha256", options.secret ?? SECRET).update(`v0:${timestamp}:${text}`).digest("hex")}`;
	const headers = {
		"content-type": "application/json",
		"x-slack-signature": signature,
		"x-slack-request-timestamp": String(timestamp),
		...(options.headers ?? {})
	};
	return new Request(options.url ?? "http://agent.test/ext/slack/events", {
		method: options.method ?? "POST",
		headers,
		...(options.method === "GET" ? {} : { body: text })
	});
}

/** What ownagent hands an extension's `fetch`, with the background work kept. */
function httpContext(options = {}) {
	const runs = [];
	const pending = [];
	const context = {
		config: options.config ?? { signingSecret: SECRET, botToken: BOT_TOKEN },
		subpath: options.subpath ?? "/events",
		run: async (input) => {
			runs.push(input);
			if (options.run !== undefined) return await options.run(input);
			return { threadId: input.threadId, status: "done", text: "Hello from the agent", model: "test-model" };
		},
		waitUntil: (promise) => {
			pending.push(Promise.resolve(promise).catch(() => undefined));
		}
	};
	return {
		context,
		runs,
		async settle() {
			await Promise.all([...pending]);
		}
	};
}

/** The extension wired to the fake Slack API and the fixed clock. */
function extension(api, options = {}) {
	return createSlackExtension({ fetch: api.fetch, now: () => NOW, ...options });
}

const mention = (channel, ts, text, extra = {}) => ({
	type: "app_mention",
	channel,
	ts,
	text,
	user: "U0USER",
	...extra
});

// ── 모양 ────────────────────────────────────────────────────────────────
test("확장 모양: 이름·설정·도구가 규격과 같다", () => {
	const slack = createSlackExtension();
	assert.equal(slack.name, "slack");
	assert.deepEqual(
		slack.config.map((field) => ({ ...field })),
		[
			{ key: "botToken", label: "Bot Token (xoxb-...)", secret: true, placeholder: "xoxb-..." },
			{ key: "signingSecret", label: "Signing Secret", secret: true, placeholder: "..." }
		]
	);
	assert.deepEqual(SLACK_CONFIG_FIELDS.map((field) => field.key), ["botToken", "signingSecret"]);
	assert.equal(slack.tools.length, 1);
	assert.equal(slack.tools[0].name, "slack_post_message");
	assert.deepEqual(slack.tools[0].parameters.required, ["channel", "text"]);
	assert.deepEqual(Object.keys(slack.tools[0].parameters.properties), ["channel", "text", "thread_ts"]);
	assert.equal(typeof slack.fetch, "function");
	assert.equal(typeof slack.onConfig, "function");
});

// ── 서명 ────────────────────────────────────────────────────────────────
test("서명: 맞는 서명은 통과하고, 틀린 서명·바뀐 본문은 401", async () => {
	const body = JSON.stringify({ type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") });
	const timestamp = String(NOW_SECONDS);
	const good = `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}`;

	assert.deepEqual(await verifySlackSignature({ secret: SECRET, body, signature: good, timestamp, nowSeconds: NOW_SECONDS }), {
		ok: true
	});
	const wrong = await verifySlackSignature({ secret: SECRET, body: `${body} `, signature: good, timestamp, nowSeconds: NOW_SECONDS });
	assert.equal(wrong.ok, false);
	assert.match(wrong.ok === false ? wrong.reason : "", /mismatch/);

	const anotherSecret = await verifySlackSignature({
		secret: "another-secret",
		body,
		signature: good,
		timestamp,
		nowSeconds: NOW_SECONDS
	});
	assert.equal(anotherSecret.ok, false);

	const api = slackApi();
	const { context } = httpContext();
	const refused = await extension(api).fetch(slackRequest(body, { signature: "v0=" + "0".repeat(64) }), context);
	assert.equal(refused.status, 401);
	assert.equal(api.calls.length, 0);
});

test("서명: 5분을 넘긴 타임스탬프는 401 (재전송 방지)", async () => {
	const body = JSON.stringify({ type: "url_verification", challenge: "c" });
	const api = slackApi();
	const slack = extension(api);

	for (const offset of [-REPLAY_WINDOW_SECONDS - 1, REPLAY_WINDOW_SECONDS + 1]) {
		const past = await slack.fetch(slackRequest(body, { timestamp: NOW_SECONDS + offset }), httpContext().context);
		assert.equal(past.status, 401, `offset ${offset}`);
	}
	const edge = await slack.fetch(slackRequest(body, { timestamp: NOW_SECONDS - REPLAY_WINDOW_SECONDS }), httpContext().context);
	assert.equal(edge.status, 200);
});

test("서명: 헤더가 없거나 숫자가 아니면 401", async () => {
	const body = JSON.stringify({ type: "url_verification", challenge: "c" });
	const api = slackApi();
	const slack = extension(api);
	const { context } = httpContext();

	const withoutSignature = slackRequest(body, { signature: "" });
	assert.equal((await slack.fetch(withoutSignature, context)).status, 401);

	const withoutTimestamp = new Request("http://agent.test/ext/slack/events", {
		method: "POST",
		headers: { "x-slack-signature": "v0=00" },
		body
	});
	assert.equal((await slack.fetch(withoutTimestamp, context)).status, 401);

	const notNumeric = await slack.fetch(slackRequest(body, { timestamp: "now" }), context);
	assert.equal(notNumeric.status, 401);
});

test("설정: 서명 비밀이 비어 있으면 503", async () => {
	const api = slackApi();
	const slack = extension(api);
	const { context, runs } = httpContext({ config: { botToken: BOT_TOKEN } });
	const response = await slack.fetch(slackRequest({ type: "url_verification", challenge: "c" }), context);
	assert.equal(response.status, 503);
	assert.equal(runs.length, 0);
	assert.match((await response.json()).error, /Signing Secret/);
});

// ── Slack 핸드셰이크와 재전송 ───────────────────────────────────────────
test("url_verification: 서명을 확인한 뒤 challenge 를 그대로 돌려준다", async () => {
	const api = slackApi();
	const { context, runs } = httpContext();
	const response = await extension(api).fetch(
		slackRequest({ type: "url_verification", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" }),
		context
	);
	assert.equal(response.status, 200);
	assert.match(response.headers.get("content-type") ?? "", /application\/json/);
	assert.deepEqual(await response.json(), { challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
	assert.equal(runs.length, 0);
	assert.equal(api.calls.length, 0);
});

test("재전송: X-Slack-Retry-Num 이 있으면 200 만 주고 아무것도 하지 않는다", async () => {
	const api = slackApi();
	const { context, runs } = httpContext({
		run: async () => {
			throw new Error("a retry must not run the agent");
		}
	});
	const body = { type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") };
	const response = await extension(api).fetch(
		slackRequest(body, { headers: { "x-slack-retry-num": "2", "x-slack-retry-reason": "http_timeout" } }),
		context
	);
	assert.equal(response.status, 200);
	assert.equal(runs.length, 0);
	assert.equal(api.calls.length, 0);
});

test("모르는 이벤트 종류와 모양이 깨진 본문: 200 / 400", async () => {
	const api = slackApi();
	const { context } = httpContext();
	const slack = extension(api);

	const other = await slack.fetch(slackRequest({ type: "app_rate_limited", minute_rate_limited: 1 }), context);
	assert.equal(other.status, 200);

	const broken = await slack.fetch(slackRequest("{not json"), context);
	assert.equal(broken.status, 400);

	const array = await slack.fetch(slackRequest(JSON.stringify([1, 2])), context);
	assert.equal(array.status, 400);

	const noChallenge = await slack.fetch(slackRequest({ type: "url_verification" }), context);
	assert.equal(noChallenge.status, 400);
});

test("경로: /ext/slack/events 만 받고 다른 경로·메서드는 거절한다", async () => {
	const api = slackApi();
	const slack = extension(api);
	const body = { type: "url_verification", challenge: "c" };

	const root = await slack.fetch(slackRequest(body, { url: "http://agent.test/ext/slack" }), httpContext({ subpath: "" }).context);
	assert.equal(root.status, 200);

	const elsewhere = await slack.fetch(slackRequest(body), httpContext({ subpath: "/other" }).context);
	assert.equal(elsewhere.status, 404);

	const get = await slack.fetch(slackRequest(body, { method: "GET" }), httpContext().context);
	assert.equal(get.status, 405);
});

// ── 이벤트 처리 ─────────────────────────────────────────────────────────
test("봇 메시지와 시스템 메시지는 무시한다", async () => {
	const api = slackApi();
	const { context, runs } = httpContext();
	const slack = extension(api);

	const cases = [
		{ type: "message", channel_type: "im", channel: "D1", ts: "1.1", text: "hi", bot_id: "B1" },
		{ type: "message", channel_type: "im", channel: "D1", ts: "1.1", text: "hi", subtype: "bot_message" },
		{ type: "message", channel_type: "im", channel: "D1", ts: "1.1", text: "edited", subtype: "message_changed" },
		{ type: "message", channel_type: "channel", channel: "C1", ts: "1.1", text: "<@U0BOT> hi" },
		{ type: "app_mention", channel: "C1", ts: "1.1", text: "<@U0BOT> hi", bot_id: "B9" }
	];
	for (const event of cases) {
		const response = await slack.fetch(slackRequest({ type: "event_callback", event }), context);
		assert.equal(response.status, 200);
	}
	assert.equal(runs.length, 0);
	assert.equal(api.calls.length, 0);
});

test("app_mention: 즉시 200, waitUntil 안에서 스레드로 답한다", async () => {
	const api = slackApi();
	const { context, runs, settle } = httpContext();
	const response = await extension(api).fetch(
		slackRequest({ type: "event_callback", event: mention("C0CHAN", "1699999.0001", "<@U0BOT> 오늘 일정 알려줘") }),
		context
	);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), "");

	await settle();
	assert.equal(runs.length, 1);
	assert.deepEqual(runs[0], { threadId: "slack-C0CHAN-1699999.0001", message: "오늘 일정 알려줘" });
	assert.equal(api.calls.length, 1);
	assert.equal(api.calls[0].url, "https://slack.com/api/chat.postMessage");
	assert.equal(api.calls[0].method, "POST");
	assert.equal(api.calls[0].headers.Authorization, `Bearer ${BOT_TOKEN}`);
	assert.deepEqual(api.calls[0].body, {
		channel: "C0CHAN",
		text: "Hello from the agent",
		thread_ts: "1699999.0001"
	});
});

test("스레드 답장: thread_ts 가 있으면 그 스레드로 이어지고 답장도 그 안에 달린다", async () => {
	const api = slackApi();
	const { context, runs, settle } = httpContext();
	await extension(api).fetch(
		slackRequest({
			type: "event_callback",
			event: mention("C0CHAN", "1700002.0002", "<@U0BOT> 이어서", { thread_ts: "1700000.0001" })
		}),
		context
	);
	await settle();
	assert.equal(runs[0].threadId, "slack-C0CHAN-1700000.0001");
	assert.equal(api.calls[0].body.thread_ts, "1700000.0001");
});

test("DM: channel_type 이 im 인 일반 메시지를 처리한다", async () => {
	const api = slackApi();
	const { context, runs, settle } = httpContext();
	await extension(api).fetch(
		slackRequest({
			type: "event_callback",
			event: { type: "message", channel_type: "im", channel: "D0DM", ts: "1700001.0001", text: "안녕", user: "U0USER" }
		}),
		context
	);
	await settle();
	assert.deepEqual(runs[0], { threadId: "slack-D0DM-1700001.0001", message: "안녕" });
	assert.equal(api.calls[0].body.channel, "D0DM");
	assert.equal(api.calls[0].body.thread_ts, "1700001.0001");
});

test("멘션이 여럿 붙어도 앞의 태그만 떼고, 남는 말이 없으면 부르지 않는다", async () => {
	assert.equal(stripLeadingMention("  <@U0BOT> <@U1> 안녕"), " <@U1> 안녕");
	assert.equal(stripLeadingMention("<@U0BOT>안녕"), "안녕");

	const api = slackApi();
	const { context, runs } = httpContext();
	const slack = extension(api);
	for (const text of ["<@U0BOT>", "  <@U0BOT>   "]) {
		await slack.fetch(slackRequest({ type: "event_callback", event: mention("C1", "1.1", text) }), context);
	}
	assert.equal(runs.length, 0);
	assert.equal(slackMessageOf(mention("C1", "1.1", "<@U0BOT>")), undefined);
});

test("답을 못 하면 짧은 안내를 같은 스레드로 보낸다", async () => {
	const api = slackApi();
	const { context, settle } = httpContext({
		run: async (input) => ({ threadId: input.threadId, status: "unanswered", text: "", reason: "model_error" })
	});
	await extension(api).fetch(slackRequest({ type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") }), context);
	await settle();
	assert.equal(api.calls.length, 1);
	assert.match(api.calls[0].body.text, /could not answer/);
	assert.match(api.calls[0].body.text, /model_error/);
	assert.equal(api.calls[0].body.thread_ts, "1.1");
});

test("빈 답과 실패한 실행도 조용히 끝나지 않는다", async () => {
	const empty = slackApi();
	const first = httpContext({ run: async (input) => ({ threadId: input.threadId, status: "done", text: "   " }) });
	await extension(empty).fetch(slackRequest({ type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") }), first.context);
	await first.settle();
	assert.equal(empty.calls.length, 0, "빈 답은 보내지 않는다");

	const broken = slackApi();
	const second = httpContext({
		run: async () => {
			throw new Error("the model is gone");
		}
	});
	await extension(broken).fetch(slackRequest({ type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") }), second.context);
	await second.settle();
	assert.equal(broken.calls.length, 1);
	assert.match(broken.calls[0].body.text, /the model is gone/);
});

test("Slack API 가 실패해도 요청은 200 이고 배경 작업이 터지지 않는다", async () => {
	const api = slackApi();
	api.respond(() => Response.json({ ok: false, error: "channel_not_found" }));
	const { context, settle } = httpContext();
	const response = await extension(api).fetch(slackRequest({ type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") }), context);
	assert.equal(response.status, 200);
	await settle();
	assert.equal(api.calls.length, 1);
});

test("Slack 에 답하기 전에 에이전트의 답을 기다리지 않는다", async () => {
	const api = slackApi();
	let release;
	const never = new Promise((settle) => {
		release = settle;
	});
	const { context, runs } = httpContext({ run: () => never });
	const response = await extension(api).fetch(slackRequest({ type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") }), context);
	assert.equal(response.status, 200);
	assert.equal(runs.length, 1);
	assert.equal(api.calls.length, 0);
	release({ threadId: "slack-C1-1.1", status: "done", text: "늦은 답" });
});

// ── 도구 ────────────────────────────────────────────────────────────────
test("slack_post_message: 토큰이 없으면 분명한 오류를 돌려준다", async () => {
	setSlackConfig({ signingSecret: SECRET });
	assert.equal(slackConfig().botToken, undefined);
	const api = slackApi();
	const tool = extension(api).tools[0];
	const result = await tool.execute({ channel: "C1", text: "hi" }, {}, {});
	assert.equal(result.isError, true);
	assert.match(result.output[0].text, /Bot Token is not set/);
	assert.equal(api.calls.length, 0);
});

test("slack_post_message: 저장된 토큰으로 channel·text·thread_ts 를 보낸다", async () => {
	const api = slackApi();
	setSlackConfig({ botToken: BOT_TOKEN, signingSecret: SECRET });
	const tool = extension(api).tools[0];

	const result = await tool.execute({ channel: "C0CHAN", text: "보고 갑니다", thread_ts: "123.45" }, {}, {});
	assert.equal(result.isError, undefined);
	assert.deepEqual(result.details, { channel: "C-SENT", ts: "1700000000.000100" });
	assert.equal(api.calls[0].url, "https://slack.com/api/chat.postMessage");
	assert.equal(api.calls[0].headers.Authorization, `Bearer ${BOT_TOKEN}`);
	assert.deepEqual(api.calls[0].body, { channel: "C0CHAN", text: "보고 갑니다", thread_ts: "123.45" });

	const noThread = await tool.execute({ channel: "C0CHAN", text: "스레드 없이" }, {}, {});
	assert.equal(noThread.isError, undefined);
	assert.deepEqual(api.calls[1].body, { channel: "C0CHAN", text: "스레드 없이" });
});

test("slack_post_message: 인자가 비었거나 Slack 이 거절하면 오류 결과", async () => {
	const api = slackApi();
	setSlackConfig({ botToken: BOT_TOKEN });
	const tool = extension(api).tools[0];

	const noChannel = await tool.execute({ text: "hi" }, {}, {});
	assert.equal(noChannel.isError, true);
	assert.match(noChannel.output[0].text, /needs a channel/);

	api.respond(() => Response.json({ ok: false, error: "not_in_channel" }));
	const refused = await tool.execute({ channel: "C1", text: "hi" }, {}, {});
	assert.equal(refused.isError, true);
	assert.match(refused.output[0].text, /not_in_channel/);

	api.respond(() => new Response("gateway timeout", { status: 504 }));
	const badGateway = await tool.execute({ channel: "C1", text: "hi" }, {}, {});
	assert.equal(badGateway.isError, true);
	assert.match(badGateway.output[0].text, /HTTP 504/);
});

test("fetch 도 서명한 요청의 설정으로 도구의 설정을 새로 고친다", async () => {
	const api = slackApi();
	const slack = extension(api);
	setSlackConfig(undefined);
	const { context } = httpContext({ config: { signingSecret: SECRET, botToken: "xoxb-from-request" } });
	await slack.fetch(slackRequest({ type: "url_verification", challenge: "c" }), context);
	assert.equal(slackConfig().botToken, "xoxb-from-request");

	const tool = slack.tools[0];
	const result = await tool.execute({ channel: "C1", text: "설정 확인" }, {}, {});
	assert.equal(result.isError, undefined);
	assert.equal(api.calls[0].headers.Authorization, "Bearer xoxb-from-request");
});

test("onConfig: 설정만 받아도 /ext/slack/events 없이 도구가 그 토큰으로 동작한다", async () => {
	setSlackConfig(undefined);
	const api = slackApi();
	const slack = extension(api);

	// ownagent 가 도구를 설치하기 직전에 부르는 것과 같은 호출: 동기이고 반환값이 없다.
	const returned = slack.onConfig({ botToken: "xoxb-from-onconfig", signingSecret: SECRET });
	assert.equal(returned, undefined);
	assert.equal(slackConfig().botToken, "xoxb-from-onconfig");

	const tool = slack.tools[0];
	const result = await tool.execute({ channel: "C0CHAN", text: "훅으로 받은 토큰" }, {}, {});
	assert.equal(result.isError, undefined);
	assert.equal(api.calls.length, 1);
	assert.equal(api.calls[0].headers.Authorization, "Bearer xoxb-from-onconfig");
	assert.deepEqual(api.calls[0].body, { channel: "C0CHAN", text: "훅으로 받은 토큰" });

	// 저장된 값 없이 시작하면 훅은 빈 설정을 받는다. 그때는 예전 토큰을 쓰지 않는다.
	slack.onConfig({});
	const empty = await tool.execute({ channel: "C0CHAN", text: "hi" }, {}, {});
	assert.equal(empty.isError, true);
	assert.match(empty.output[0].text, /Bot Token is not set/);
	assert.equal(api.calls.length, 1, "토큰이 없으면 Slack 을 부르지 않는다");
});

test("서명이 틀린 요청은 도구의 설정을 바꾸지 않는다", async () => {
	setSlackConfig({ botToken: "xoxb-good" });
	const api = slackApi();
	const { context } = httpContext({ config: { signingSecret: SECRET, botToken: "xoxb-evil" } });
	const response = await extension(api).fetch(
		slackRequest({ type: "event_callback", event: mention("C1", "1.1", "<@U0BOT> hi") }, { signature: "v0=bad" }),
		context
	);
	assert.equal(response.status, 401);
	assert.equal(slackConfig().botToken, "xoxb-good");
});

test("postSlackMessage: 토큰이 비면 Slack 을 부르지 않고 던진다", async () => {
	await assert.rejects(() => postSlackMessage({ token: "  ", channel: "C1", text: "hi" }), /Bot Token/);
});
