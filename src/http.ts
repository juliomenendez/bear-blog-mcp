import { createServer } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { PublicError, type Blog } from '../packages/core/src/index.ts';
import { required } from './config.ts';
import { maxBytes, serverFactory, scope } from './service.ts';

const metadataPath = '/.well-known/oauth-protected-resource/mcp';

function httpsURL(env: NodeJS.ProcessEnv, key: string) {
  const value = required(env, key);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PublicError('Invalid URL for ' + key + '.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new PublicError(
      'Set ' + key + ' to an HTTPS URL without credentials, queries or fragments.',
    );
  return url;
}

export function httpConfig(env: NodeJS.ProcessEnv) {
  const resource = httpsURL(env, 'MCP_PUBLIC_URL');
  if (resource.pathname !== '/mcp') throw new PublicError('MCP_PUBLIC_URL must end with /mcp.');
  const port = Number(env.MCP_PORT ?? 8787);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new PublicError('Invalid MCP_PORT.');
  httpsURL(env, 'MCP_ISSUER');
  return {
    resource,
    issuer: required(env, 'MCP_ISSUER'),
    jwks: httpsURL(env, 'MCP_JWKS_URI'),
    subject: required(env, 'MCP_SUBJECT'),
    port,
  };
}

type HttpConfig = ReturnType<typeof httpConfig>;

// One owner per deployment. An issuer's other users have no access, even with
// valid tokens. The OAuth token is never forwarded to Bear or to media hosts.
export async function httpServer(
  blog: Blog,
  config: HttpConfig,
  getKey: JWTVerifyGetKey = createRemoteJWKSet(config.jwks),
  send?: typeof fetch,
) {
  const { resource, issuer, subject } = config;
  const factory = await serverFactory(blog, { subject }, send);
  const handler = createMcpHandler(factory, { maxRequestBodySize: maxBytes });
  const mcp = toNodeHandler(handler, { maxRequestBodySize: maxBytes });
  const challenge =
    'Bearer resource_metadata="' + resource.origin + metadataPath + '", scope="' + scope + '"';
  const metadata = JSON.stringify({
    resource: resource.href,
    authorization_servers: [issuer],
    scopes_supported: [scope],
    bearer_methods_supported: ['header'],
  });
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (
      req.headers.host !== resource.host ||
      (req.headers.origin && req.headers.origin !== resource.origin)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (
      req.method === 'GET' &&
      (req.url === metadataPath || req.url === '/.well-known/oauth-protected-resource')
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(metadata);
      return;
    }
    if (req.url !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token) {
      res.writeHead(401, { 'WWW-Authenticate': challenge }).end();
      return;
    }
    try {
      const { payload } = await jwtVerify(token, getKey, {
        algorithms: ['RS256', 'ES256'],
        issuer,
        audience: resource.href,
        subject,
        requiredClaims: ['exp', 'iat', 'sub'],
      });
      if (typeof payload.scope !== 'string' || !payload.scope.split(' ').includes(scope)) {
        res
          .writeHead(403, { 'WWW-Authenticate': challenge + ', error="insufficient_scope"' })
          .end();
        return;
      }
    } catch {
      res.writeHead(401, { 'WWW-Authenticate': challenge + ', error="invalid_token"' }).end();
      return;
    }
    try {
      await mcp(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.on('close', () => {
    void handler.close();
  });
  return server;
}
