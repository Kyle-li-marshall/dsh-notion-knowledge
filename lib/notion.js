export const NOTION_MCP_URL = "https://mcp.notion.com/mcp";
export const NOTION_MCP_PROTOCOL_VERSION = "2025-06-18";
export const NOTION_CREDENTIAL_REF = "NOTION_OAUTH";
export const NOTION_CLIENT_NAME = "dsh-notion-knowledge";
export const NOTION_CLIENT_VERSION = "0.1.0";

const DEFAULT_TIMEOUT_MS = 45_000;
const CLOSE_TIMEOUT_MS = 2_000;
const MAX_ERROR_DETAIL = 800;

export class NotionMcpError extends Error {
  constructor(message, { code = "NOTION_MCP_ERROR", status, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "NotionMcpError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function shortDetail(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_DETAIL);
}

/** Read the access token from either DSH's stored OAuth JSON or a raw token. */
export function extractNotionAccessToken(value) {
  let parsed = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      throw new NotionMcpError("The Notion credential is empty.", { code: "NOTION_NOT_CONNECTED" });
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = trimmed;
    }
  }
  if (typeof parsed === "string" && parsed.trim().length > 0) return parsed.trim();
  if (parsed && typeof parsed === "object" && typeof parsed.accessToken === "string" && parsed.accessToken.trim().length > 0) {
    return parsed.accessToken.trim();
  }
  throw new NotionMcpError(
    "The stored Notion credential does not contain an access token. Reconnect Notion in DSH and try again.",
    { code: "NOTION_NOT_CONNECTED" },
  );
}

function hyphenateId(hex) {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Accept a Notion page id (with or without dashes) or a Notion page URL, and
 * return the dashed lowercase id expected by the Notion MCP page_id field.
 */
export function normalizeNotionPageId(input) {
  if (typeof input !== "string") {
    throw new NotionMcpError("A Notion page id or URL must be a string.", { code: "NOTION_INVALID_PAGE" });
  }
  const value = input.trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    return value.toLowerCase();
  }
  if (/^[0-9a-f]{32}$/i.test(value)) return hyphenateId(value.toLowerCase());

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new NotionMcpError(
      "That is not a Notion page id or URL. Pass a 32-character page id, or a https://www.notion.so/... / https://app.notion.com/p/... URL.",
      { code: "NOTION_INVALID_PAGE" },
    );
  }
  if (!/(^|\.)notion\.(so|com)$/i.test(url.hostname)) {
    throw new NotionMcpError("The URL must point to notion.so or notion.com.", { code: "NOTION_INVALID_PAGE" });
  }

  const segments = url.pathname.split("/").filter(Boolean);
  const last = segments.at(-1) ?? "";
  let hex = last.match(/([0-9a-f]{32})$/i)?.[1];
  if (!hex) {
    const compact = url.pathname.replace(/-/g, "");
    const matches = compact.match(/[0-9a-f]{32}/gi);
    hex = matches?.at(-1);
  }
  if (!hex) {
    throw new NotionMcpError(
      "No Notion page id was found in that URL. Use a full page URL, not a view, database, or workspace link.",
      { code: "NOTION_INVALID_PAGE" },
    );
  }
  return hyphenateId(hex.toLowerCase());
}

export function notionPageUrl(pageId) {
  return `https://www.notion.so/${pageId.replaceAll("-", "")}`;
}

/** Parse a Streamable HTTP MCP response (JSON or SSE event stream). */
export function decodeMcpBody(text, contentType = "") {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new NotionMcpError("Notion returned a response that was not valid JSON.", {
        code: "NOTION_INVALID_RESPONSE",
      });
    }
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  const messages = [];
  let data = [];
  let hasData = false;
  const flush = () => {
    if (hasData) {
      const payload = data.join("\n");
      try {
        messages.push(JSON.parse(payload));
      } catch {
        // Ignore keep-alive or non-JSON SSE events; the request checks for a matching response.
      }
    }
    data = [];
    hasData = false;
  };
  for (const line of trimmed.split(/\r\n|\r|\n/)) {
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      hasData = true;
      data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  flush();
  return messages;
}

/**
 * A deliberately small Streamable HTTP MCP client. It only needs initialize,
 * one tools/call, and session cleanup; no SDK dependency is required.
 */
export class NotionMcpClient {
  constructor({
    accessToken,
    endpoint = NOTION_MCP_URL,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  }) {
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      throw new NotionMcpError("A Notion access token is required.", { code: "NOTION_NOT_CONNECTED" });
    }
    if (typeof fetchImpl !== "function") {
      throw new NotionMcpError("This DSH runtime does not provide fetch.", { code: "NOTION_UNSUPPORTED" });
    }
    this.accessToken = accessToken;
    this.endpoint = endpoint;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.protocolVersion = null;
    this.initialized = false;
    this.nextId = 1;
  }

  signalWithTimeout(signal, timeoutMs = this.timeoutMs) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  }

  async httpError(response, operation) {
    let detail = "";
    try {
      detail = shortDetail(await response.text());
    } catch {
      // The status code is still useful when the body cannot be read.
    }
    const unauthorized = response.status === 401 || response.status === 403;
    const message = unauthorized
      ? "Notion rejected the stored authorization. Reconnect Notion in DSH, then try again."
      : `Notion MCP ${operation} failed with HTTP ${response.status}${detail ? `: ${detail}` : "."}`;
    return new NotionMcpError(message, {
      code: unauthorized ? "NOTION_UNAUTHORIZED" : "NOTION_HTTP_ERROR",
      status: response.status,
    });
  }

  async post(payload, { signal, notification = false } = {}) {
    const headers = {
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId !== null) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.protocolVersion !== null) headers["MCP-Protocol-Version"] = this.protocolVersion;

    let response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: this.signalWithTimeout(signal),
      });
    } catch (error) {
      if (error?.name === "TimeoutError") {
        throw new NotionMcpError("Notion did not respond before the request timed out.", {
          code: "NOTION_TIMEOUT",
          cause: error,
        });
      }
      throw error;
    }

    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;

    if (notification) {
      if (!response.ok) throw await this.httpError(response, "notification");
      try {
        await response.body?.cancel();
      } catch {
        // Consumed or closed bodies do not affect a successful notification.
      }
      return undefined;
    }

    if (!response.ok) throw await this.httpError(response, payload.method ?? "request");
    const contentType = response.headers.get("content-type") ?? "";
    const messages = decodeMcpBody(await response.text(), contentType);
    const reply = messages.find((message) => message && message.id === payload.id);
    if (reply === undefined) {
      throw new NotionMcpError("Notion returned no response for the request.", {
        code: "NOTION_INVALID_RESPONSE",
      });
    }
    if (reply.error !== undefined) {
      const message = typeof reply.error.message === "string" ? reply.error.message : "Unknown Notion MCP error.";
      throw new NotionMcpError(`Notion MCP error: ${shortDetail(message)}`, {
        code: "NOTION_MCP_ERROR",
      });
    }
    return reply.result;
  }

  async request(method, params, signal) {
    const id = this.nextId++;
    return this.post({ jsonrpc: "2.0", id, method, params }, { signal });
  }

  async initialize(signal) {
    if (this.initialized) return;
    const result = await this.request(
      "initialize",
      {
        protocolVersion: NOTION_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: NOTION_CLIENT_NAME, version: NOTION_CLIENT_VERSION },
      },
      signal,
    );
    if (!result || typeof result !== "object") {
      throw new NotionMcpError("Notion returned an invalid initialize result.", {
        code: "NOTION_INVALID_RESPONSE",
      });
    }
    this.protocolVersion =
      typeof result.protocolVersion === "string" ? result.protocolVersion : NOTION_MCP_PROTOCOL_VERSION;
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, { signal, notification: true });
    this.initialized = true;
  }

  async callTool(name, args, { signal } = {}) {
    try {
      await this.initialize(signal);
      const result = await this.request("tools/call", { name, arguments: args }, signal);
      if (result?.isError === true) {
        const detail = Array.isArray(result.content)
          ? result.content
              .filter((block) => block?.type === "text" && typeof block.text === "string")
              .map((block) => block.text)
              .join("\n")
          : "";
        throw new NotionMcpError(
          detail.length > 0 ? `Notion rejected the request: ${shortDetail(detail)}` : "Notion rejected the request.",
          { code: "NOTION_TOOL_ERROR" },
        );
      }
      return result;
    } finally {
      await this.close();
    }
  }

  async close() {
    const sessionId = this.sessionId;
    this.sessionId = null;
    this.initialized = false;
    if (sessionId === null) return;
    try {
      await this.fetchImpl(this.endpoint, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Mcp-Session-Id": sessionId,
          ...(this.protocolVersion === null ? {} : { "MCP-Protocol-Version": this.protocolVersion }),
        },
        signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
      });
    } catch {
      // Session cleanup is best-effort, including when the caller was aborted.
    }
  }
}

function parseCreatedPage(content) {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    try {
      const parsed = JSON.parse(block.text);
      const page = parsed?.pages?.[0];
      if (page && typeof page.id === "string") return page;
    } catch {
      // Try the next text block.
    }
  }
  return undefined;
}

/** Extract the first created page from a notion-create-pages tool result. */
export function readCreatedPage(result) {
  const structured = result?.structuredContent?.pages?.[0];
  const page =
    structured && typeof structured.id === "string" ? structured : parseCreatedPage(result?.content);
  if (!page || typeof page.id !== "string") {
    throw new NotionMcpError("Notion did not return the id of the created page.", {
      code: "NOTION_INVALID_RESPONSE",
    });
  }
  const pageId = normalizeNotionPageId(page.id);
  return {
    pageId,
    pageUrl: typeof page.url === "string" && page.url.length > 0 ? page.url : notionPageUrl(pageId),
  };
}

/** Extract the page id from a notion-update-page tool result. */
export function readUpdatedPageId(result, fallback) {
  const id = result?.structuredContent?.page_id;
  if (typeof id === "string" && id.length > 0) return normalizeNotionPageId(id);
  return fallback;
}
