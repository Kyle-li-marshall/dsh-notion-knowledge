import test from "node:test";
import assert from "node:assert/strict";

import {
  NotionMcpClient,
  NotionMcpError,
  decodeMcpBody,
  extractNotionAccessToken,
  normalizeNotionPageId,
  notionPageUrl,
  readCreatedPage,
  readUpdatedPageId,
} from "../lib/notion.js";

const PAGE_ID = "43a0bf78-99a4-81e5-a35c-e0bf56c7c0f5";

test("normalizes Notion ids and page URLs", () => {
  assert.equal(normalizeNotionPageId("43A0BF7899A481E5A35CE0BF56C7C0F5"), PAGE_ID);
  assert.equal(
    normalizeNotionPageId("https://app.notion.com/p/43a0bf7899a481e5a35ce0bf56c7c0f5?pvs=204"),
    PAGE_ID,
  );
  assert.equal(
    normalizeNotionPageId("https://www.notion.so/My-notes-43a0bf7899a481e5a35ce0bf56c7c0f5?pvs=4"),
    PAGE_ID,
  );
  assert.equal(notionPageUrl(PAGE_ID), "https://www.notion.so/43a0bf7899a481e5a35ce0bf56c7c0f5");
  assert.throws(() => normalizeNotionPageId("https://example.com/p/43a0bf7899a481e5a35ce0bf56c7c0f5"), {
    code: "NOTION_INVALID_PAGE",
  });
  assert.throws(() => normalizeNotionPageId("not a page"), { code: "NOTION_INVALID_PAGE" });
});

test("reads the access token from DSH OAuth JSON or a raw token", () => {
  assert.equal(extractNotionAccessToken(JSON.stringify({ accessToken: "token-a" })), "token-a");
  assert.equal(extractNotionAccessToken(" token-b "), "token-b");
  assert.throws(() => extractNotionAccessToken(JSON.stringify({ accessToken: "" })), {
    code: "NOTION_NOT_CONNECTED",
  });
  assert.throws(() => extractNotionAccessToken({}), { code: "NOTION_NOT_CONNECTED" });
});

test("decodes JSON and SSE MCP responses", () => {
  assert.deepEqual(decodeMcpBody('{"jsonrpc":"2.0","id":1,"result":{}}', "application/json"), [
    { jsonrpc: "2.0", id: 1, result: {} },
  ]);
  assert.deepEqual(
    decodeMcpBody(
      'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\ndata: {"jsonrpc":"2.0","id":3}\n\n',
      "text/event-stream; charset=utf-8",
    ),
    [
      { jsonrpc: "2.0", id: 2, result: { ok: true } },
      { jsonrpc: "2.0", id: 3 },
    ],
  );
  assert.throws(() => decodeMcpBody("not json", "application/json"), { code: "NOTION_INVALID_RESPONSE" });
});

test("reads created page ids from structuredContent and text fallback", () => {
  const fromStructured = readCreatedPage({
    structuredContent: { pages: [{ id: PAGE_ID, url: "https://app.notion.com/p/abc" }] },
  });
  assert.equal(fromStructured.pageId, PAGE_ID);
  assert.equal(fromStructured.pageUrl, "https://app.notion.com/p/abc");

  const fromText = readCreatedPage({
    content: [{ type: "text", text: JSON.stringify({ pages: [{ id: PAGE_ID }] }) }],
  });
  assert.equal(fromText.pageId, PAGE_ID);
  assert.equal(fromText.pageUrl, notionPageUrl(PAGE_ID));
  assert.throws(() => readCreatedPage({ content: [] }), { code: "NOTION_INVALID_RESPONSE" });

  assert.equal(readUpdatedPageId({ structuredContent: { page_id: PAGE_ID } }, "unused"), PAGE_ID);
  assert.equal(readUpdatedPageId({}, PAGE_ID), PAGE_ID);
});

test("runs initialize → tools/call → session delete over Streamable HTTP", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://mcp.notion.com/mcp");
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ method: init.method, headers: init.headers, body });
    if (body?.method === "initialize") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }),
        {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "session-1" },
        },
      );
    }
    if (body?.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body?.method === "tools/call") {
      const payload = {
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: "{\"pages\":[{\"id\":\"" + PAGE_ID + "\"}]}" }] },
      };
      return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (init.method === "DELETE") return new Response(null, { status: 200 });
    throw new Error(`unexpected request: ${init.method} ${init.body}`);
  };

  const client = new NotionMcpClient({ accessToken: "secret", fetchImpl });
  const result = await client.callTool("notion-create-pages", { pages: [] });

  assert.deepEqual(result, {
    content: [{ type: "text", text: "{\"pages\":[{\"id\":\"" + PAGE_ID + "\"}]}" }],
  });
  assert.equal(calls.length, 4);
  assert.equal(calls[0].body.method, "initialize");
  assert.equal(calls[0].headers.Authorization, "Bearer secret");
  assert.equal(calls[0].headers["Mcp-Session-Id"], undefined);
  assert.equal(calls[1].body.method, "notifications/initialized");
  assert.equal(calls[1].headers["Mcp-Session-Id"], "session-1");
  assert.equal(calls[2].headers["Mcp-Session-Id"], "session-1");
  assert.equal(calls[2].headers["MCP-Protocol-Version"], "2025-06-18");
  assert.equal(calls[2].body.params.name, "notion-create-pages");
  assert.equal(calls[3].method, "DELETE");
  assert.equal(calls[3].headers["Mcp-Session-Id"], "session-1");
  assert.equal(client.sessionId, null);
  assert.equal(client.initialized, false);
});

test("turns HTTP errors, JSON-RPC errors, and tool errors into stable errors", async () => {
  const unauthorized = new NotionMcpClient({
    accessToken: "secret",
    fetchImpl: async () => new Response("denied", { status: 401 }),
  });
  await assert.rejects(() => unauthorized.callTool("notion-create-pages", {}), (error) => {
    assert.ok(error instanceof NotionMcpError);
    assert.equal(error.code, "NOTION_UNAUTHORIZED");
    assert.equal(error.status, 401);
    return true;
  });

  const toolFailure = new NotionMcpClient({
    accessToken: "secret",
    fetchImpl: async (_url, init) => {
      const body = init.body === undefined ? undefined : JSON.parse(init.body);
      if (body?.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s" },
        });
      }
      if (body?.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body?.method === "tools/call") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "Not permitted" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 200 });
    },
  });
  await assert.rejects(() => toolFailure.callTool("notion-create-pages", {}), {
    code: "NOTION_TOOL_ERROR",
    message: /Not permitted/,
  });
});
