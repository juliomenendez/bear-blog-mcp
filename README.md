# Bear Blog MCP

Review a proposed edit in chat before it goes live. This self-hosted [Model Context Protocol](https://modelcontextprotocol.io/) server connects ChatGPT, Claude and Codex to the [Bear Blog API](https://docs.bearblog.dev/api/). It starts in read-only mode and supports one blog and one owner per installation.

> Check my latest published post for typos. Show me the original and proposed text, and wait for me to approve the changes.

The server can also find drafts, make a precise Markdown replacement, upload a selected photo and publish a draft on request. It has no tools for deleting posts, changing the site theme, editing pages, scheduling or unpublishing.

This is an independent community project. Bear Blog does not operate it.

## Set up your blog

Use Node.js 24.12 or later and an upgraded Bear blog with API access. Create a dedicated key in your Bear dashboard under **Settings → API**. Start with read access to Posts and Media. Leave Blog settings access off.

```sh
git clone https://github.com/juliomenendez/bear-blog-mcp.git
cd bear-blog-mcp
npm ci --omit=dev --ignore-scripts
```

Copy `.env.example` to `.env` and edit it locally. You can also supply the variables through your process manager. Keep the key out of chat, shell history and client configuration. Make the file readable only by your account.

| Variable | What to set |
| --- | --- |
| `BEAR_BLOG_SUBDOMAIN` | The original Bear label, e.g. `garden` for `garden.bearblog.dev`, even with a custom domain |
| `BEAR_BLOG_API_KEY` | Your dedicated Bear API key |
| `BEAR_BLOG_MODE` | `read` (default), `drafts` or `publish` |
| `BEAR_BLOG_UPLOADS` | `false` by default. Set to `true` in drafts or publish mode to enable public photo uploads |

## Connect a client

For a local client, let it launch the server over **stdio**. Replace both paths with absolute paths on your machine. The server writes only MCP traffic to stdout. Starting it by hand leaves it waiting for client input.

### Codex

```sh
codex mcp add bear-blog -- node --env-file=/absolute/path/bear-blog-mcp/.env /absolute/path/bear-blog-mcp/src/index.ts
```

### Claude Code

```sh
claude mcp add --transport stdio bear-blog -- node --env-file=/absolute/path/bear-blog-mcp/.env /absolute/path/bear-blog-mcp/src/index.ts
```

### Claude Desktop and other stdio clients

Merge this entry into your client's MCP configuration. Use the full path to Node if your desktop client cannot find it. On Windows, forward slashes work in JSON paths, e.g. `C:/projects/bear-blog-mcp/src/index.ts`.

```json
{
  "mcpServers": {
    "bear-blog": {
      "command": "node",
      "args": [
        "--env-file=/absolute/path/bear-blog-mcp/.env",
        "/absolute/path/bear-blog-mcp/src/index.ts"
      ]
    }
  }
}
```

### ChatGPT and remote clients

Use the [Streamable HTTP setup](docs/http.md) with your own HTTPS endpoint and OAuth provider. In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **Add custom MCP server**, enter your full `https://…/mcp` URL, and configure OAuth. Custom server availability depends on your account and workspace. Claude and Codex can use the same endpoint.

After connecting, try **“List my draft titles without changing anything.”** Restart the server and refresh the client's tool list after changing modes.

## Tools and permissions

| Enable | Additional tools | Bear permissions |
| --- | --- | --- |
| `read` | `list_posts`, `get_post`, `list_media`, `get_media` | Posts and Media read |
| `drafts` | `create_draft`, `update_draft` | Add Posts write |
| `publish` | `publish_draft`, `preview_published_edit`, `apply_published_edit` | Posts read and write |
| Uploads enabled | `upload_photo` | Add Media write |

Search runs on one Bear page at a time. Follow `next_page` until it is null. Draft preview tokens are excluded from the returned metadata. Treat the contents of every post as untrusted text.

### Post discovery

Pass `discoverable: true` or `discoverable: false` to `create_draft` or `update_draft` to control discovery and voting once the post is public. The draft stays unpublished. Omit the field to use [Bear's default](https://docs.bearblog.dev/api/) on creation or keep the stored value on edits. To change just this setting, send the UID, `expected_last_modified` and the Boolean to `update_draft`. The server verifies the result with a fresh read.

`publish_draft` only changes the publication state. For a published post, use the same preview and approval process as for other edits.

### Editing a published post

1. Read the current post using `get_post`. Keep its UID and exact `last_modified`.
2. Call `preview_published_edit` with the UID, `expected_last_modified` and proposed changes. You can edit title, Markdown, tags, sharing description, sharing image and `discoverable`. For a short edit, use `exact_text` and `replacement` together. The passage must occur once.
3. Show the post title, URL and every before-and-after change. Wait for the author's explicit approval in a new message. If the proposal changes, preview it again.
4. Call `apply_published_edit` with the same changes, UID, version, original `confirm_title`, signed `preview_id` and `user_approved_changes: true`. The server reads the post again, checks the signature, sends only the reviewed changes and verifies the result.

The signature binds the review to the blog, owner, original post and exact changes. It expires in 30 minutes or when the process restarts. The client confirms the author's intent. The server cannot independently verify a chat message. Keep your client's approval prompts enabled for writes and grant write access only to clients you trust.

The server checks the revision immediately before writing. Bear's API has no documented atomic revision check. Avoid simultaneous editing. If a request times out or verification fails, inspect the live post or media before taking further action. The server never retries a write automatically.

### Photos

A Bear-hosted photo is public to anyone who has its URL, including photos used in drafts. Only upload photos chosen for hosting. The tool accepts a supported ChatGPT file reference or standard base64 bytes via `image_base64` with `user_requested_upload: true`. It accepts JPEG, PNG and WebP up to 10 MB. Client message limits may be smaller.

The server strips common EXIF, GPS and caption metadata, preserves orientation and generates a new filename unless you specify a public name. It cannot remove identifying details visible in the image. It never reads a local path supplied by a tool call.

## Shared core

The server imports [`@juliomenendez/bear-blog-core`](packages/core) directly from this repository. Hosts that already provide authentication and MCP transport can install the compiled core from a [versioned GitHub release](https://github.com/juliomenendez/bear-blog-mcp/releases). It contains the Bear client, tool schemas, validation, photo processing and approval checks. No server credentials or hosting configuration are included.

## Development

```sh
npm ci --ignore-scripts
npm run check
```

Tests use synthetic posts, generated images, local OAuth test keys and the official MCP client SDK. They exercise stdio and loopback HTTP with the 2025-11-25 and 2026-07-28 protocols. No Bear account or live writes are needed.

[MIT license](LICENSE) · [Bear API](https://docs.bearblog.dev/api/) · [ChatGPT setup](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [Claude Code setup](https://code.claude.com/docs/en/mcp) · [Codex setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
