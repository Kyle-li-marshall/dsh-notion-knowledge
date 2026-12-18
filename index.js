import {
  NOTION_CLIENT_NAME,
  NOTION_CREDENTIAL_REF,
  NotionMcpClient,
  NotionMcpError,
  extractNotionAccessToken,
  normalizeNotionPageId,
  notionPageUrl,
  readCreatedPage,
  readUpdatedPageId,
} from "./lib/notion.js";

export const name = NOTION_CLIENT_NAME;
export const inject = ["tools", "credentials"];

const MAX_TITLE_LENGTH = 200;

const ACCESS_TOKEN_HINT =
  "Connect Notion in DSH first (the Notion connection provides the NOTION_OAUTH credential), then try again.";

function fail(message, code = "NOTION_INVALID_INPUT") {
  return new NotionMcpError(message, { code });
}

function requireString(value, field) {
  if (typeof value !== "string") throw fail(`${field} must be a string.`);
  return value;
}

function credentialsService(ctx) {
  return ctx.get?.("credentials") ?? ctx.credentials;
}

async function notionAccessToken(ctx) {
  const credentials = credentialsService(ctx);
  if (credentials === undefined) {
    throw new NotionMcpError(
      "The DSH credentials service is unavailable. Make sure Notion is connected in DSH, then try again.",
      { code: "NOTION_NOT_CONNECTED" },
    );
  }

  let hit;
  try {
    hit = await credentials.resolve(NOTION_CREDENTIAL_REF);
  } catch (error) {
    throw new NotionMcpError(
      `Could not read the Notion credential from DSH: ${error instanceof Error ? error.message : String(error)}`,
      { code: "NOTION_CREDENTIAL_ERROR", cause: error },
    );
  }
  if (hit === undefined || hit === null || typeof hit.value !== "string" || hit.value.length === 0) {
    throw new NotionMcpError(ACCESS_TOKEN_HINT, { code: "NOTION_NOT_CONNECTED" });
  }
  return extractNotionAccessToken(hit.value);
}

function rethrowFriendly(error) {
  if (error instanceof NotionMcpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new NotionMcpError(`The Notion request failed: ${message}`, {
    code: "NOTION_REQUEST_FAILED",
    cause: error,
  });
}

async function withNotion(ctx, signal, action) {
  const accessToken = await notionAccessToken(ctx);
  const client = new NotionMcpClient({
    accessToken,
    fetchImpl: globalThis.fetch,
  });
  try {
    return await action(client, signal);
  } catch (error) {
    throw rethrowFriendly(error);
  }
}

const saveOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action", "pageId", "pageUrl", "title", "draft"],
  properties: {
    action: { type: "string", enum: ["created"] },
    pageId: { type: "string" },
    pageUrl: { type: "string" },
    title: { type: "string" },
    draft: { type: "boolean" },
  },
};

const appendOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action", "pageId", "pageUrl"],
  properties: {
    action: { type: "string", enum: ["appended"] },
    pageId: { type: "string" },
    pageUrl: { type: "string" },
  },
};

const saveTool = {
  name: "notion_save_knowledge",
  description:
    "Save durable knowledge (a note, decision, reference, or summary) as a new page in the user's connected Notion workspace. " +
    "Pass parent_page with a Notion page id or page URL to create a child page there. " +
    "Omit parent_page to save a private Notion draft (the user can move it later). " +
    "Use when the user asks to save something to Notion. Returns the new page's id and URL.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["title", "content"],
    properties: {
      title: {
        type: "string",
        minLength: 1,
        maxLength: MAX_TITLE_LENGTH,
        description: "A short page title, 1–200 characters.",
      },
      content: {
        type: "string",
        minLength: 1,
        description: "The page body as Notion-flavored Markdown. Headings, lists, tables, and code fences are supported.",
      },
      parent_page: {
        type: "string",
        description:
          "Optional Notion page id or page URL under which to create a child page. Omit to create a private draft.",
      },
    },
  },
  output: {
    schema: saveOutputSchema,
    render(_args, value) {
      return [
        {
          type: "text",
          text: `${value.draft ? "Saved a private Notion draft" : "Saved a new Notion page"}: ${value.title}\n${value.pageUrl}`,
        },
      ];
    },
  },
};

async function executeSave(ctx, args, exec) {
  const rawTitle = requireString(args.title, "title");
  const title = rawTitle.trim();
  if (title.length === 0) throw fail("title must not be empty.");
  if (title.length > MAX_TITLE_LENGTH) throw fail(`title must be at most ${MAX_TITLE_LENGTH} characters.`);

  const content = requireString(args.content, "content");
  if (content.trim().length === 0) throw fail("content must not be empty.");

  let parentPageId;
  if (args.parent_page !== undefined && args.parent_page !== null) {
    const parent = requireString(args.parent_page, "parent_page");
    if (parent.trim().length > 0) parentPageId = normalizeNotionPageId(parent);
  }

  return withNotion(ctx, exec?.signal, async (client, signal) => {
    const request = {
      pages: [{ properties: { title }, content }],
      allow_async: false,
    };
    if (parentPageId === undefined) request.creation_mode = "draft";
    else request.parent = { type: "page_id", page_id: parentPageId };

    const result = await client.callTool("notion-create-pages", request, { signal });
    const page = readCreatedPage(result);
    return {
      action: "created",
      pageId: page.pageId,
      pageUrl: page.pageUrl,
      title,
      draft: parentPageId === undefined,
    };
  });
}

const appendTool = {
  name: "notion_append_knowledge",
  description:
    "Append a Markdown section to the end of an existing Notion page. " +
    "Pass page with a Notion page id or URL and the Markdown content to add. " +
    "Use when the user asks to add knowledge to a specific existing page rather than creating a new one. " +
    "Returns the page's id and URL.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["page", "content"],
    properties: {
      page: {
        type: "string",
        description: "The Notion page id or page URL to append to.",
      },
      content: {
        type: "string",
        minLength: 1,
        description: "Notion-flavored Markdown to append to the end of the page.",
      },
    },
  },
  output: {
    schema: appendOutputSchema,
    render(_args, value) {
      return [
        {
          type: "text",
          text: `Appended to Notion page:\n${value.pageUrl}`,
        },
      ];
    },
  },
};

async function executeAppend(ctx, args, exec) {
  const page = requireString(args.page, "page");
  if (page.trim().length === 0) throw fail("page must not be empty.");
  const content = requireString(args.content, "content");
  if (content.trim().length === 0) throw fail("content must not be empty.");

  const requestedPageId = normalizeNotionPageId(page);
  return withNotion(ctx, exec?.signal, async (client, signal) => {
    const result = await client.callTool(
      "notion-update-page",
      {
        page_id: requestedPageId,
        command: "insert_content",
        content: content.startsWith("\n") ? content : `\n${content}`,
        allow_async: false,
      },
      { signal },
    );
    const pageId = readUpdatedPageId(result, requestedPageId);
    return { action: "appended", pageId, pageUrl: notionPageUrl(pageId) };
  });
}

/**
 * Register the two Notion knowledge tools. Credentials and network access are
 * only touched when a tool is called; nothing runs at plugin load time.
 */
export function apply(ctx) {
  ctx.tools.register({ ...saveTool, execute: (args, exec) => executeSave(ctx, args, exec) });
  ctx.tools.register({ ...appendTool, execute: (args, exec) => executeAppend(ctx, args, exec) });
}
