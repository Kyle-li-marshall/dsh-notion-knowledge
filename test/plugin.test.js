import test from "node:test";
import assert from "node:assert/strict";

import { apply } from "../index.js";

const PAGE_ID = "43a0bf78-99a4-81e5-a35c-e0bf56c7c0f5";
const PARENT_ID = "11111111-2222-3333-4444-555555555555";

function createContext(token = JSON.stringify({ accessToken: "test-token" }), source = "test") {
  const registered = [];
  const resolvedRefs = [];
  const credentials = {
    async resolve(ref) {
      resolvedRefs.push(ref);
      return token === undefined ? undefined : { value: token, source };
    },
  };
  return {
    registered,
    resolvedRefs,
    ctx: {
      get(name) {
        return name === "credentials" ? credentials : undefined;
      },
      tools: {
        register(tool) {
          registered.push(tool);
          return () => {};
        },
      },
    },
  };
}

function installFakeNotionFetch(t) {
  const original = globalThis.fetch;
  const state = { toolCalls: [], sessionCount: 0, requestCount: 0 };
  state.fetchImpl = async (_url, init) => {
    state.requestCount += 1;
    if (init.method === "DELETE") return new Response(null, { status: 200 });
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      state.sessionCount += 1;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": `session-${state.sessionCount}` },
      });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/call") {
      state.toolCalls.push({ name: body.params.name, args: body.params.arguments });
      if (body.params.name === "notion-create-pages") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                pages: [{ id: PAGE_ID, url: `https://app.notion.com/p/${PAGE_ID.replaceAll("-", "")}?pvs=204` }],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.params.name === "notion-update-page") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { page_id: body.params.arguments.page_id } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    throw new Error(`unexpected fake request: ${init.method} ${init.body}`);
  };
  globalThis.fetch = state.fetchImpl;
  t.after(() => {
    globalThis.fetch = original;
  });
  return state;
}

test("registers both Notion tools and saves as a draft when no parent is given", async (t) => {
  const { ctx, registered, resolvedRefs } = createContext();
  const state = installFakeNotionFetch(t);
  apply(ctx);

  assert.deepEqual(registered.map((tool) => tool.name).sort(), [
    "notion_append_knowledge",
    "notion_save_knowledge",
  ]);
  const save = registered.find((tool) => tool.name === "notion_save_knowledge");

  const result = await save.execute({ title: "  My note  ", content: "# Hello" }, { signal: AbortSignal.timeout(5000) });
  assert.equal(result.action, "created");
  assert.equal(result.pageId, PAGE_ID);
  assert.equal(result.pageUrl, "https://app.notion.com/p/43a0bf7899a481e5a35ce0bf56c7c0f5?pvs=204");
  assert.equal(result.title, "My note");
  assert.equal(result.draft, true);
  assert.deepEqual(resolvedRefs, ["NOTION_OAUTH"]);
  assert.equal(state.sessionCount, 1);

  const create = state.toolCalls[0];
  assert.equal(create.name, "notion-create-pages");
  assert.equal(create.args.creation_mode, "draft");
  assert.equal(create.args.allow_async, false);
  assert.equal(create.args.parent, undefined);
  assert.deepEqual(create.args.pages, [{ properties: { title: "My note" }, content: "# Hello" }]);
  assert.match(save.output.render({}, result)[0].text, /private Notion draft/);
  assert.match(save.output.render({}, result)[0].text, /https:\/\/app\.notion\.com/);
});

test("creates a child page under a parent URL and appends Markdown to an existing page", async (t) => {
  const { ctx, registered } = createContext();
  const state = installFakeNotionFetch(t);
  apply(ctx);
  const save = registered.find((tool) => tool.name === "notion_save_knowledge");
  const append = registered.find((tool) => tool.name === "notion_append_knowledge");

  const child = await save.execute(
    {
      title: "Child",
      content: "Body",
      parent_page: `https://www.notion.so/Some-Page-${PARENT_ID.replaceAll("-", "")}?pvs=4`,
    },
    {},
  );
  assert.equal(child.draft, false);
  assert.equal(state.toolCalls[0].args.parent.page_id, PARENT_ID);
  assert.equal(state.toolCalls[0].args.parent.type, "page_id");
  assert.equal(state.toolCalls[0].args.creation_mode, undefined);
  assert.match(save.output.render({}, child)[0].text, /Saved a new Notion page/);

  const appended = await append.execute(
    { page: `https://app.notion.com/p/${PAGE_ID.replaceAll("-", "")}?pvs=204`, content: "## More" },
    {},
  );
  assert.deepEqual(appended, {
    action: "appended",
    pageId: PAGE_ID,
    pageUrl: "https://www.notion.so/43a0bf7899a481e5a35ce0bf56c7c0f5",
  });
  const update = state.toolCalls.at(-1);
  assert.equal(update.name, "notion-update-page");
  assert.equal(update.args.page_id, PAGE_ID);
  assert.equal(update.args.command, "insert_content");
  assert.equal(update.args.allow_async, false);
  assert.equal(update.args.content, "\n## More");
  assert.match(append.output.render({}, appended)[0].text, /Appended to Notion page/);
});

test("validates input before networking and explains a missing Notion connection", async (t) => {
  const { ctx, registered } = createContext();
  const state = installFakeNotionFetch(t);
  apply(ctx);
  const save = registered.find((tool) => tool.name === "notion_save_knowledge");
  const append = registered.find((tool) => tool.name === "notion_append_knowledge");

  await assert.rejects(() => save.execute({ title: "   ", content: "x" }, {}), { code: "NOTION_INVALID_INPUT" });
  await assert.rejects(() => save.execute({ title: "x", content: "  " }, {}), { code: "NOTION_INVALID_INPUT" });
  await assert.rejects(() => save.execute({ title: "x", content: "y", parent_page: "https://example.com/abc" }, {}), {
    code: "NOTION_INVALID_PAGE",
  });
  await assert.rejects(() => append.execute({ page: "not-a-page", content: "x" }, {}), {
    code: "NOTION_INVALID_PAGE",
  });
  assert.equal(state.requestCount, 0);

  const disconnected = createContext(null);
  apply(disconnected.ctx);
  await assert.rejects(
    () => disconnected.registered.find((tool) => tool.name === "notion_save_knowledge").execute({ title: "x", content: "y" }, {}),
    { code: "NOTION_NOT_CONNECTED" },
  );
  assert.equal(state.requestCount, 0);
});

test("mentions the DSH Notion connection when no credential exists", async () => {
  const { ctx, registered } = createContext(null);
  apply(ctx);
  const save = registered.find((tool) => tool.name === "notion_save_knowledge");
  await assert.rejects(() => save.execute({ title: "T", content: "C" }, {}), (error) => {
    assert.equal(error.code, "NOTION_NOT_CONNECTED");
    assert.match(error.message, /Connect Notion in DSH/);
    return true;
  });
});
