# dsh-notion-knowledge

A DeepSeek Harness (DSH) plugin that lets the assistant save useful knowledge to Notion from chat.

It adds two tools:

| Tool | What it does |
| --- | --- |
| `notion_save_knowledge` | Creates a new Notion page. Pass `parent_page` to place it under an existing page; omit it to create a private draft. |
| `notion_append_knowledge` | Appends a Markdown section to the end of an existing Notion page. |

## Requirements

- DeepSeek Harness `0.3.0-rc.2` or later.
- A Notion account connected in DSH. The plugin reuses the `NOTION_OAUTH` credential stored by the existing DSH Notion connection and calls Notion's official hosted MCP endpoint. It has no other npm dependencies and does not store or print the token.

If Notion is not connected, the tools return a short message asking you to connect it first. The plugin does not start its own OAuth flow.

## Installation

Install the bundle with the DSH plugin manager, pointing it at the checked-out folder (or at a packed copy of it), then enable it in the current profile. From a shell:

```bash
dsh plugin --profile desktop add /absolute/path/to/dsh-notion-knowledge
```

After the bundle is accepted by the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) catalog, it can also be installed from the DSH plugin market.

## Usage

Ask the assistant in natural language:

> 把这份部署说明保存到 Notion，标题叫「DeepSeek Harness 部署说明」。

Or name a parent page / an existing page explicitly:

> Save this decision under https://app.notion.com/p/0123456789abcdef0123456789abcdef as "Release decision".

> Append the following checklist to my "Onboarding" Notion page: …

The assistant calls `notion_save_knowledge` or `notion_append_knowledge` for you. Both return the page id and a link to the page.

### Tool arguments

`notion_save_knowledge`

- `title` (required): 1–200 characters.
- `content` (required): Notion-flavored Markdown.
- `parent_page` (optional): a Notion page id or URL. Omit it to create a private Notion draft.

`notion_append_knowledge`

- `page` (required): a Notion page id or URL.
- `content` (required): Markdown to append.

## How it works

1. Reads the existing DSH Notion OAuth access token from the `NOTION_OAUTH` credential. The token stays in the main process and is used only for the Authorization header.
2. Opens a Streamable HTTP MCP session at `https://mcp.notion.com/mcp` and calls `notion-create-pages` or `notion-update-page`.
3. For a new page without `parent_page`, uses Notion's `creation_mode: "draft"`. With `parent_page`, it creates a child page under that page. Appends use `insert_content` at the end of the page.
4. Waits for the synchronous Notion result (`allow_async: false`) and returns the page id and URL.

The plugin never writes the token into configuration, logs, or tool results. Page content is sent to Notion through the official endpoint; no telemetry is collected by the plugin.

## Limitations

- The plugin creates and appends pages; it does not replace, move, or delete content.
- Appending is additive and preserves the existing page content.
- Page ids must belong to the Notion account connected in DSH.
- If DSH's Notion authorization has expired, reconnect Notion in DSH and try again. This tiny plugin intentionally does not implement its own token refresh flow.

## Development

Requires Node.js 22+ (the DSH runtime).

```bash
node --test
```

The tests use only Node's built-in test runner and a fake `fetch`; no network or Notion account is needed.

## License

MIT
