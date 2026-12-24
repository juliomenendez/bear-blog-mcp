# Host a private MCP endpoint

Run one process per blog and owner. Use this path for ChatGPT or remote clients. For local Claude or Codex use, [stdio](../README.md#connect-a-client) needs no web server or OAuth provider.

The Node process listens on loopback. A TLS reverse proxy forwards requests to it. Your OAuth provider signs access tokens. The server validates them before invoking MCP tools. Only the Bear API receives your Bear key.

## 1. Configure OAuth

Choose an OAuth provider that supports [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization), authorization code with PKCE S256, and a client registration method supported by your client. For ChatGPT, follow the [OpenAI authentication guide](https://developers.openai.com/plugins/build/auth) and register the exact callback URI shown by ChatGPT when required.

Register the public endpoint as the resource, including the path `/mcp`. Configure the provider to issue signed JWT **access tokens** with these claims.

| Claim | Expected value |
| --- | --- |
| `iss` | The exact issuer URL, including any trailing slash |
| `aud` | The public MCP endpoint URL |
| `sub` | Your own stable subject ID from the provider |
| `scope` | A space-separated string containing `bear:blog` |
| `iat`, `exp` | Issued-at and expiration times |

The server verifies RS256 or ES256 signatures against the configured HTTPS JWKS endpoint. It rejects other users, other audiences, expired tokens and missing scopes. Keep the provider's authorization policy restricted to the intended owner. Use separate credentials for each installation. Bear keys and ID tokens do not serve as MCP access tokens.

## 2. Start the server

In addition to the [Bear variables](../README.md#set-up-your-blog), set these variables in the deployment environment. Replace every example with the values from your deployment.

```dotenv
MCP_PUBLIC_URL=https://blog-tools.example.org/mcp
MCP_ISSUER=https://auth.example.org/
MCP_JWKS_URI=https://auth.example.org/.well-known/jwks.json
MCP_SUBJECT=your-subject-id
MCP_PORT=8787
```

Run from the project directory with a private environment file.

```sh
node --env-file=.env src/index.ts --http
```

Omit `--env-file=.env` when your service manager injects the variables. Use a single process so previews stay valid across requests.

## 3. Configure HTTPS

Use a dedicated host, preserve the public Host header and pass through Authorization and MCP headers. The server accepts requests without a browser Origin header and rejects an Origin different from the configured external origin. Do not log request bodies, cookies, access tokens or signed attachment URLs. Limit request rates at the proxy. The maximum request body is 14,000,000 bytes to accommodate a 10 MB base64 image.

For example, a Caddyfile on the same host can use this configuration.

```caddyfile
blog-tools.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Check the two public discovery and authentication responses before adding a client.

```sh
curl -i https://blog-tools.example.org/.well-known/oauth-protected-resource/mcp
curl -i https://blog-tools.example.org/mcp
```

The first request should return JSON describing your resource and issuer. The second should return HTTP 401 with a Bearer challenge. The root discovery path `/.well-known/oauth-protected-resource` is also available.

## 4. Connect

- **ChatGPT** — Open [Plugins](https://chatgpt.com/plugins), choose **Add custom MCP server**, select the HTTPS connection and OAuth, then enter your full endpoint URL. Review the discovered tools, sign in with the configured owner account and try a read-only query.
- **Claude Code** — Run `claude mcp add --transport http bear-blog https://blog-tools.example.org/mcp` and use `/mcp` to sign in.
- **Codex** — Run `codex mcp add bear-blog --url https://blog-tools.example.org/mcp`, then `codex mcp login bear-blog`.

If the provider returns 401, check issuer, audience, subject, signing keys and expiration. A 403 can indicate a mismatched Host, disallowed Origin or missing scope. Never paste credentials into an issue or chat.
