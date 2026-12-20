#!/usr/bin/env node
/** MCP server for twitterapi.io (see README.md for details). */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import "dotenv/config";

const BASE_URL = "https://api.twitterapi.io";
const DEFAULT_TIMEOUT_MS = 60_000;

const compatibleReads = process.env.X_READ_PROVIDER === "blipbird";

function getApiKey(): string {
  const name = compatibleReads ? "BLIPBIRD_API_KEY" : "TWITTERAPI_IO_KEY";
  const key = process.env[name]?.trim();
  if (!key) throw new Error(`${name} environment variable is not set.`);
  return key;
}

function timeParam(value?: string): string | undefined {
  if (!compatibleReads || !value || /^\d{1,11}$/.test(value)) return value;
  // The tool accepts dates, but the compatible endpoint requires Unix seconds.
  const ms = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) || !Number.isFinite(ms) || ms < 0) {
    throw new Error("Expected an ISO date or Unix seconds for the mentions time filter.");
  }
  return String(Math.floor(ms / 1000));
}

function cleanUsername(name: string): string {
  return name.trim().replace(/^@+/, "");
}

/**
 * Build twitterapi.io `login_cookies` from the account's browser cookies.
 * Reads `auth_token` and `ct0` and returns the value the v2 write endpoints
 * expect: base64 of the JSON object `{"auth_token": ..., "ct0": ...}`.
 */
function buildLoginCookies(): string {
  const authToken = process.env.TWITTERAPI_IO_AUTH_TOKEN;
  const ct0 = process.env.TWITTERAPI_IO_CT0;
  if (!authToken || !ct0) {
    throw new Error(
      "TWITTERAPI_IO_AUTH_TOKEN and TWITTERAPI_IO_CT0 must be set. " +
        "Copy both from your logged-in X browser session cookies.",
    );
  }
  const raw = JSON.stringify({ auth_token: authToken, ct0 });
  return Buffer.from(raw, "utf-8").toString("base64");
}

function getProxy(): string {
  const proxy = process.env.TWITTERAPI_IO_PROXY;
  if (!proxy || !proxy.trim()) {
    throw new Error(
      "TWITTERAPI_IO_PROXY must be set for write actions. " +
        "Use a high-quality residential proxy, e.g. http://user:pass@ip:port.",
    );
  }
  return proxy.trim();
}

async function apiFetch(
  method: "GET" | "POST",
  path: string,
  opts: { params?: Record<string, string | undefined>; body?: unknown } = {},
): Promise<any> {
  if (compatibleReads && (method !== "GET" || opts.body !== undefined)) {
    throw new Error("The selected provider is read-only.");
  }
  const origin = compatibleReads ? "https://api.blipbird.com" : BASE_URL;
  const url = new URL(`${origin}${path}`);
  if (opts.params) {
    for (const [k, v] of Object.entries(opts.params)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
    }
  }

  const headers: Record<string, string> = { "x-api-key": getApiKey() };
  const init: RequestInit = { method, headers, redirect: "error" };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  init.signal = controller.signal;
  try {
    const resp = await fetch(url, init);
    if (!compatibleReads && resp.status === 410) {
      throw new Error("HTTP 410: TwitterAPI.io discontinued service. Retrying will not help.");
    }
    if (!resp.ok) throw new Error(`${url.host} ${method} ${path} failed: ${resp.status}`);
    const text = await resp.text();
    const data = text ? JSON.parse(text) : {};
    if (method === "GET" && (data?.status === "error" || !Array.isArray(data?.tweets))) {
      throw new Error(`${url.host} returned no usable tweet list for ${path}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function jsonResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

const server = new McpServer({ name: "twitterapi-io", version: "0.1.0" });

server.registerTool(
  "get_user_mentions",
  {
    title: "Get user mentions",
    description:
      "Fetch tweets mentioning a specific X/Twitter user. Makes a single request per call. " +
      "The caller handles pagination by passing `cursor` (from a previous `next_cursor`).",
    inputSchema: {
      user_name: z.string().describe("X username, with or without @"),
      since_time: z.string().optional().describe("Start time filter (e.g. 2025-06-01 or ISO datetime)"),
      until_time: z.string().optional().describe("End time filter"),
      cursor: z.string().optional().describe("Pagination cursor from a previous response's next_cursor"),
      query_type: z.enum(["Latest", "Relevance"]).optional().describe("Sort mode (default Latest)"),
      limit: z.number().int().positive().optional().describe("Max tweets to return from this single request (default 50)"),
    },
  },
  async ({ user_name, since_time, until_time, cursor, query_type, limit }) => {
    if (compatibleReads && query_type === "Relevance") {
      throw new Error("The selected mentions provider supports only Latest ordering.");
    }
    const username = cleanUsername(user_name);
    if (!username) throw new Error("user_name is required");

    const data = await apiFetch("GET", "/twitter/user/mentions", {
      params: {
        userName: username,
        sinceTime: timeParam(since_time),
        untilTime: timeParam(until_time),
        cursor,
        queryType: compatibleReads ? undefined : query_type ?? "Latest",
      },
    });

    const allTweets: any[] = data.tweets ?? [];
    const max = limit ?? 50;
    const tweets = allTweets.length > max ? allTweets.slice(0, max) : allTweets;

    const result: Record<string, unknown> = {
      tweets,
      count: tweets.length,
      has_next_page: Boolean(data.has_next_page),
      next_cursor: data.next_cursor,
      status: data.status,
      msg: data.msg,
    };
    if ("code" in data) result.code = data.code;
    if (tweets.length < allTweets.length) result.note = `Truncated to limit=${max}`;

    return jsonResult(result);
  },
);

server.registerTool(
  "get_tweet_thread_context",
  {
    title: "Get tweet thread context",
    description:
      "Fetch one page of the conversation thread around a tweet (to find links in context). " +
      "Returns the original tweet, intermediate replies up the chain, the tweet itself, and its " +
      "direct replies; each tweet includes `entities.urls` with expanded links. Makes exactly one " +
      "request per call: pages are uneven (a page may be empty while `has_next_page` is true), so " +
      "pass `next_cursor` back as `cursor` to fetch the next page.",
    inputSchema: {
      tweet_id: z.string().describe("The tweet ID to get the thread context for"),
      cursor: z.string().optional().describe("Pagination cursor from a previous response's next_cursor"),
    },
  },
  async ({ tweet_id, cursor }) => {
    if (!tweet_id) throw new Error("tweet_id is required");

    const data = await apiFetch("GET", "/twitter/tweet/thread_context", {
      params: { tweetId: tweet_id, cursor },
    });

    const tweets: any[] = data.tweets ?? [];
    return jsonResult({
      tweets,
      count: tweets.length,
      has_next_page: Boolean(data.has_next_page),
      next_cursor: data.next_cursor,
      status: data.status,
      msg: data.msg,
    });
  },
);

server.registerTool(
  "create_tweet",
  {
    title: "Create tweet",
    description:
      "Create or reply to a tweet via the v2 endpoint. Uses `login_cookies` built from the " +
      "account's `auth_token`/`ct0` env vars (requires TWITTERAPI_IO_AUTH_TOKEN, TWITTERAPI_IO_CT0, " +
      "TWITTERAPI_IO_PROXY).",
    inputSchema: {
      tweet_text: z.string().describe("The text content of the tweet"),
      reply_to_tweet_id: z.string().optional().describe("Tweet ID to reply to (makes this a reply)"),
      attachment_url: z.string().optional().describe("URL for quote (alternative to quote_tweet_id)"),
      community_id: z.string().optional().describe("Post inside a specific community"),
      is_note_tweet: z.boolean().optional().describe("Allow >280 chars (Premium accounts)"),
      media_ids: z.array(z.string()).optional().describe("Media IDs from prior /twitter/upload_media_v2"),
      quote_tweet_id: z.string().optional().describe("Tweet ID to quote"),
      schedule_for: z.string().optional().describe("ISO-8601 future time e.g. 2026-01-20T10:00:00.000Z"),
    },
  },
  async (a) => {
    if (!a.tweet_text) throw new Error("tweet_text is required");

    if (compatibleReads) throw new Error("The selected provider is read-only.");
    const body: Record<string, unknown> = {
      tweet_text: a.tweet_text,
      login_cookies: buildLoginCookies(),
      proxy: getProxy(),
    };
    if (a.reply_to_tweet_id) body.reply_to_tweet_id = a.reply_to_tweet_id;
    if (a.attachment_url) body.attachment_url = a.attachment_url;
    if (a.community_id) body.community_id = a.community_id;
    if (a.is_note_tweet) body.is_note_tweet = true;
    if (a.media_ids) body.media_ids = a.media_ids;
    if (a.quote_tweet_id) body.quote_tweet_id = a.quote_tweet_id;
    if (a.schedule_for) body.schedule_for = a.schedule_for;

    const data = await apiFetch("POST", "/twitter/create_tweet_v2", { body });
    return jsonResult(data);
  },
);

server.registerTool(
  "delete_tweet",
  {
    title: "Delete tweet",
    description:
      "Delete a tweet by ID (must be owned by the logged-in account). Uses `login_cookies` built " +
      "from the account's `auth_token`/`ct0` env vars.",
    inputSchema: {
      tweet_id: z.string().describe("The ID of the tweet to delete"),
    },
  },
  async ({ tweet_id }) => {
    if (!tweet_id) throw new Error("tweet_id is required");

    if (compatibleReads) throw new Error("The selected provider is read-only.");
    const body = {
      tweet_id,
      login_cookies: buildLoginCookies(),
      proxy: getProxy(),
    };
    const data = await apiFetch("POST", "/twitter/delete_tweet_v2", { body });
    return jsonResult(data);
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
