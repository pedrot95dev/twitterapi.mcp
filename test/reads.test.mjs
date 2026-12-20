import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Run the built server over real stdio. Install the fake before the server starts.
const mock = `
  globalThis.fetch = async (url, init) => {
    if (url.hostname === "api.twitterapi.io") return new Response("private detail", { status: 410 });
    if (url.hostname !== "api.blipbird.com" || init.headers["x-api-key"] !== "test-only" ||
        init.method !== "GET" || init.redirect !== "error" || init.body) throw new Error("unexpected request");
    return Response.json({ tweets: [{ path: url.pathname, params: Object.fromEntries(url.searchParams) }],
      has_next_page: true, next_cursor: "more+" });
  };
`;

async function start(t, overrides = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "data:text/javascript," + encodeURIComponent(mock), "dist/index.js"],
    env: { DOTENV_CONFIG_PATH: "test/no-file", TWITTERAPI_IO_KEY: "old",
           X_READ_PROVIDER: "blipbird", BLIPBIRD_API_KEY: "test-only", ...overrides },
  });
  const client = new Client({ name: "read-test", version: "1" });
  t.after(() => client.close());
  await client.connect(transport);
  return (name, args) => client.callTool({ name, arguments: args });
}

test("mentions convert the documented dates and preserve opaque cursors", async (t) => {
  const call = await start(t);
  const reply = await call("get_user_mentions", {
    user_name: "@reader", cursor: "A+B=", since_time: "2025-01-01", until_time: "2025-01-02T00:00:00Z",
  });
  const result = JSON.parse(reply.content[0].text);
  assert.equal(result.next_cursor, "more+");
  assert.equal(result.tweets[0].path, "/twitter/user/mentions");
  assert.deepEqual(result.tweets[0].params, {
    userName: "reader", cursor: "A+B=", sinceTime: "1735689600", untilTime: "1735776000",
  });
});

test("thread context forwards the string ID without rounding", async (t) => {
  const call = await start(t);
  const id = "1900123456789012345";
  const reply = await call("get_tweet_thread_context", { tweet_id: id, cursor: "abc" });
  assert.deepEqual(JSON.parse(reply.content[0].text).tweets[0], {
    path: "/twitter/tweet/thread_context", params: { tweetId: id, cursor: "abc" },
  });
});

test("unsupported ordering and write tools fail before transport", async (t) => {
  const call = await start(t);
  const reply = await call("get_user_mentions", { user_name: "reader", query_type: "Relevance" });
  assert.match(reply.content[0].text, /Latest/);
  for (const [name, args] of [["create_tweet", {tweet_text: "example"}], ["delete_tweet", {tweet_id: "12"}]]) {
    const result = await call(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /read-only/);
  }
});

test("an absent read key does not select the legacy key", async (t) => {
  const call = await start(t, { BLIPBIRD_API_KEY: "" });
  const reply = await call("get_user_mentions", { user_name: "reader" });
  assert.match(reply.content[0].text, /BLIPBIRD_API_KEY/);
});

test("a legacy 410 is actionable without echoing the response", async (t) => {
  const call = await start(t, { X_READ_PROVIDER: "" });
  const reply = await call("get_user_mentions", { user_name: "reader" });
  assert.match(reply.content[0].text, /410.*discontinued/);
  assert.doesNotMatch(reply.content[0].text, /private detail/);
});
