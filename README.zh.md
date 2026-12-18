# dsh-notion-knowledge

一个 DeepSeek Harness（DSH）插件：在对话中把值得长期保留的知识保存到 Notion。

它提供两个工具：

| 工具 | 作用 |
| --- | --- |
| `notion_save_knowledge` | 新建 Notion 页面。传 `parent_page` 就建在指定页面下面；不传则创建私有草稿。 |
| `notion_append_knowledge` | 在已有 Notion 页面末尾追加一段 Markdown。 |

## 前置条件

- DeepSeek Harness `0.3.0-rc.2` 或更高版本。
- 在 DSH 里已经连接 Notion。插件复用 DSH 现有 Notion 连接保存的 `NOTION_OAUTH` 凭据，并调用 Notion 官方托管 MCP 端点；不依赖额外的 npm 包，也不会保存或打印 token。

如果没有连接 Notion，工具会提示先连接。插件不会自行发起 OAuth 授权。

## 安装

用 DSH 的插件管理器把这个目录（或它的打包副本）作为 bundle 安装，然后在当前 profile 中启用。也可以在终端运行：

```bash
dsh plugin --profile desktop add /absolute/path/to/dsh-notion-knowledge
```

被 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 收录后，也可以从 DSH 插件市场安装。

## 使用

直接用自然语言对助理说，例如：

> 把这份部署说明保存到 Notion，标题叫「DeepSeek Harness 部署说明」。

也可以明确指定父页面或已有页面：

> 把这次决定保存到 https://app.notion.com/p/0123456789abcdef0123456789abcdef 下面，标题是「Release decision」。

> 把下面这份清单追加到我的「Onboarding」Notion 页面：……

助理会调用 `notion_save_knowledge` 或 `notion_append_knowledge`。两个工具都会返回页面 id 和链接。

### 工具参数

`notion_save_knowledge`

- `title`（必填）：1–200 个字符。
- `content`（必填）：Notion 风格的 Markdown。
- `parent_page`（可选）：Notion 页面 id 或 URL；不传则创建私有草稿。

`notion_append_knowledge`

- `page`（必填）：Notion 页面 id 或 URL。
- `content`（必填）：追加的 Markdown。

## 工作方式

1. 从 DSH 的 `NOTION_OAUTH` 凭据读取已有的 Notion OAuth access token。token 只留在主进程，只用于 Authorization 请求头。
2. 在 `https://mcp.notion.com/mcp` 建立 Streamable HTTP MCP 会话，调用 `notion-create-pages` 或 `notion-update-page`。
3. 没有 `parent_page` 时使用 Notion 的 `creation_mode: "draft"`；有就创建为该页面的子页面。追加使用 `insert_content`，内容放到页面末尾。
4. 等待 Notion 的同步结果（`allow_async: false`），返回页面 id 和 URL。

插件不会把 token 写进配置、日志或工具结果。页面内容通过 Notion 官方接口传输，插件不收集遥测数据。

## 限制

- 只支持新建页面和追加内容，不支持替换、移动或删除页面内容。
- 追加是增量操作，会保留页面原有内容。
- 页面 id 必须属于 DSH 已连接的 Notion 账号。
- 如果 DSH 的 Notion 授权已过期，请在 DSH 中重新连接 Notion 再试。此小插件有意不实现自己的 token 刷新流程。

## 开发

需要 Node.js 22+（DSH 运行时）。

```bash
node --test
```

测试只使用 Node 自带的测试运行器和假的 `fetch`，不需要联网或 Notion 账号。

## License

MIT
