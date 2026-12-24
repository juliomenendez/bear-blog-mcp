# Bear Blog core

This package provides the Bear API client, tool schemas, argument checks, photo processing and signed edit previews used by [Bear Blog MCP](https://github.com/juliomenendez/bear-blog-mcp). It runs on Web APIs in Node and Workers and has no runtime dependencies. The host supplies authentication, settings and the MCP transport.

## Install a pinned release

Download the core tarball from the [GitHub release](https://github.com/juliomenendez/bear-blog-mcp/releases). Check its SHA-256 against the release notes, then install the exact tarball URL with npm. Commit the lockfile and use `npm ci --ignore-scripts` for repeatable builds. Never resolve a branch or download code on a tool call.

## Use it from a trusted host

```ts
import { Bear, runTool, toolsFor } from '@juliomenendez/bear-blog-core';

const blog = { subdomain: 'example', apiKey, mode: 'read', uploads: false } as const;
const api = new Bear(blog);
const tools = toolsFor(api.policy);
const result = await runTool(api, 'list_posts', { status: 'draft' });
```

Pass model input through `runTool`. The low-level client is for trusted host code. Use `attachmentOnly: true` to require chat file references instead of allowing base64. Discovery and dispatch use the same permission checks.

For publish mode, create a context with `await newReviewContext(api.subdomain, authenticatedUserId)` once per owner and pass it as the fourth argument to `runTool`. To survive restarts, a host can supply a `ReviewContext` with a non-exportable HMAC-SHA-256 key, the configured subdomain and the authenticated user ID. Keep key management and user identification on the server. Previews expire after 30 minutes. The client must show the changes and confirm the user's subsequent approval before invoking the apply tool.

Each client rejects overlapping tool writes. Hosts that create a client per request can reuse a `createWriteGuard()` for that blog as the third constructor argument. This protects a single process or Worker isolate. It cannot prevent simultaneous edits in other processes or in Bear.

The optional Boolean `discoverable` is accepted by `create_draft`, `update_draft`, `preview_published_edit` and `apply_published_edit`. Send `false` to opt out or `true` to opt in. Omission uses Bear's default for new drafts and leaves an existing setting alone. Drafts stay unpublished until a separate, explicitly requested `publish_draft`.

## Build

From the repository root, run `npm ci --ignore-scripts`, `npm run check` and `npm run pack:core`. The package contains JavaScript, TypeScript declarations, this guide and the MIT license. The CLI imports the same source directly, so a local MCP installation needs no build.
