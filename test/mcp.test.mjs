import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { generateKeyPair, SignJWT } from 'jose';
import { blogConfig } from '../src/config.ts';
import { httpConfig, httpServer } from '../src/http.ts';
import { toolsFor } from '../packages/core/src/index.ts';

const env = { BEAR_BLOG_SUBDOMAIN: 'Example-Blog', BEAR_BLOG_API_KEY: 'fake-token-for-tests' };
const blog = blogConfig(env);
const httpEnv = {
  MCP_PUBLIC_URL: 'https://blog-tools.example.org/mcp',
  MCP_ISSUER: 'https://issuer.example.org/',
  MCP_JWKS_URI: 'https://issuer.example.org/keys',
  MCP_SUBJECT: 'writer',
};
const conf = httpConfig(httpEnv);

test('Configuration is mandatory, single-blog and read-only by default', () => {
  assert.equal(blog.subdomain, 'example-blog');
  assert.deepEqual(
    toolsFor(blog).map((t) => t.name),
    ['list_posts', 'get_post', 'list_media', 'get_media'],
  );
  for (const BEAR_BLOG_SUBDOMAIN of [
    '',
    'a/b',
    '..',
    '-name',
    'name-',
    'a.b',
    'a%2fb',
    'a'.repeat(64),
  ]) {
    assert.throws(() => blogConfig({ ...env, BEAR_BLOG_SUBDOMAIN }));
  }
  for (const extra of [
    { BEAR_BLOG_API_KEY: '' },
    { BEAR_BLOG_API_KEY: 'a\nb' },
    { BEAR_BLOG_MODE: 'admin' },
    { BEAR_BLOG_UPLOADS: 'true' },
    { BEAR_BLOG_UPLOADS: 'yes' },
  ]) {
    assert.throws(() => blogConfig({ ...env, ...extra }));
  }
  const drafts = toolsFor(blogConfig({ ...env, BEAR_BLOG_MODE: 'drafts' }));
  assert.deepEqual(
    drafts.slice(4).map((t) => t.name),
    ['create_draft', 'update_draft'],
  );
  assert.equal(toolsFor({ ...blog, mode: 'drafts', uploads: true }).length, 7);
  assert.equal(toolsFor({ ...blog, mode: 'publish', uploads: true }).length, 10);
});

test('HTTP refuses missing OAuth settings, insecure URLs and unknown paths', () => {
  for (const key of Object.keys(httpEnv)) assert.throws(() => httpConfig({ ...httpEnv, [key]: '' }));
  for (const extra of [
    { MCP_PUBLIC_URL: 'http://localhost/mcp' },
    { MCP_PUBLIC_URL: 'https://example.org/' },
    { MCP_ISSUER: 'https://name:pass@example.org/' },
    { MCP_JWKS_URI: 'http://example.org/' },
    { MCP_PORT: '70000' },
  ]) {
    assert.throws(() => httpConfig({ ...httpEnv, ...extra }));
  }
});

const protocols = [
  ['legacy', '2025-11-25'],
  ['auto', '2026-07-28'],
];
function client(mode) {
  return new Client(
    { name: 'mcp-integration-test', version: '1.0.0' },
    { versionNegotiation: { mode } },
  );
}
for (const [mode, version] of protocols) {
  test('stdio ' + version + ' lists only enabled tools and rejects direct writes', async (t) => {
    const c = client(mode);
    t.after(() => c.close());
    await c.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
        env,
      }),
    );
    assert.equal(c.getNegotiatedProtocolVersion(), version);
    const result = await c.listTools();
    assert.equal(result.tools.length, 4);
    assert.ok(!JSON.stringify(result).includes(env.BEAR_BLOG_API_KEY));
    await assert.rejects(c.callTool({ name: 'publish_draft', arguments: {} }), /disabled/);
    const bad = await c.callTool({ name: 'get_post', arguments: { uid: '../invalid' } });
    assert.equal(bad.isError, true);
  });
}

const signing = await generateKeyPair('ES256');
function accessToken(extra = {}, key = signing.privateKey) {
  return new SignJWT({
    scope: 'bear:blog',
    iss: conf.issuer,
    aud: conf.resource.href,
    sub: conf.subject,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...extra,
  })
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuedAt()
    .sign(key);
}

// A loopback HTTP client stands in for the TLS proxy and preserves the public
// Host. Tokens are temporary test credentials. Bear is a local fixture.
async function start(t, send) {
  const server = await httpServer(
    { ...blog, mode: 'publish', uploads: true },
    conf,
    async () => signing.publicKey,
    send,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return async function viaProxy(input, options = {}) {
    const r = new Request(input, options);
    const body = await r.text();
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: new URL(r.url).pathname,
      method: r.method,
      headers: { host: new URL(r.url).host, ...Object.fromEntries(r.headers) },
    });
    const pending = once(req, 'response');
    req.end(body);
    const [res] = await pending;
    const data = await text(res);
    return new Response(data || null, { status: res.statusCode, headers: res.headers });
  };
}

test('HTTP advertises OAuth and checks signature, expiry, audience, issuer, subject, scope, Host and Origin', async (t) => {
  let upstream = 0;
  const send = await start(t, async () => {
    upstream++;
    throw Error();
  });
  const url = conf.resource.href;
  const denied = await send(url, { method: 'POST' });
  assert.equal(denied.status, 401);
  const discovery = denied.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  const metadata = await (await send(discovery)).json();
  assert.deepEqual(metadata.authorization_servers, [conf.issuer]);
  assert.equal(metadata.resource, url);
  assert.deepEqual(metadata.scopes_supported, ['bear:blog']);
  assert.equal((await send('https://another.example.org/mcp')).status, 403);
  assert.equal((await send(url, { headers: { origin: 'https://untrusted.example.org' } })).status, 403);
  assert.equal((await send('https://blog-tools.example.org/other')).status, 404);
  for (const claims of [
    { sub: 'someone-else' },
    { iss: 'https://other.example.org' },
    { aud: 'unrelated' },
    { exp: 0 },
    { exp: undefined },
  ]) {
    const token = await accessToken(claims);
    assert.equal((await send(url, { headers: { authorization: 'Bearer ' + token } })).status, 401);
  }
  const wrongKey = await generateKeyPair('ES256');
  const invalid = await accessToken({}, wrongKey.privateKey);
  assert.equal((await send(url, { headers: { authorization: 'Bearer ' + invalid } })).status, 401);
  const low = await accessToken({ scope: 'other' });
  assert.equal((await send(url, { headers: { authorization: 'Bearer ' + low } })).status, 403);
  assert.equal(upstream, 0);
});

for (const [mode, version] of protocols) {
  test(
    'Streamable HTTP ' + version + ' reviews a post across separate authenticated requests',
    async (t) => {
      let saved = {
        uid: 'post123',
        title: 'Morning',
        slug: 'morning',
        url: 'https://example.org/morning/',
        content: 'Before.',
        publish: true,
        is_page: false,
        last_modified: 'v1',
        published_date: '2024-02-01T09:00:00Z',
      };
      const writes = [];
      const fetch = await start(t, async (url, req) => {
        assert.equal(url, 'https://bearblog.dev/example-blog/api/v1/post/post123/');
        assert.equal(req.headers.Authorization, 'Bearer ' + env.BEAR_BLOG_API_KEY);
        assert.equal(req.redirect, 'manual');
        if (req.method === 'PATCH') {
          writes.push(JSON.parse(req.body));
          saved = { ...saved, ...writes.at(-1), last_modified: 'v2' };
        }
        return Response.json(saved);
      });
      const c = client(mode);
      t.after(() => c.close());
      const token = await accessToken();
      const transport = new StreamableHTTPClientTransport(conf.resource, {
        fetch,
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      });
      await c.connect(transport);
      assert.equal(c.getNegotiatedProtocolVersion(), version);
      const listed = (await c.listTools()).tools;
      assert.equal(listed.length, 10);
      for (const tool of listed)
        assert.deepEqual(tool._meta.securitySchemes, [{ type: 'oauth2', scopes: ['bear:blog'] }]);
      assert.deepEqual(listed.find((t) => t.name === 'upload_photo')._meta['openai/fileParams'], [
        'file',
      ]);
      const call = (name, args) => c.callTool({ name, arguments: args });
      const read = await call('get_post', { uid: saved.uid });
      assert.equal(JSON.parse(read.content[0].text).title, 'Morning');
      const edit = { uid: saved.uid, expected_last_modified: 'v1', content: 'After.' };
      const response = await call('preview_published_edit', edit);
      const preview = JSON.parse(response.content[0].text);
      assert.equal(preview.changes.content.before, 'Before.');
      const confirm = {
        ...edit,
        preview_id: preview.preview_id,
        confirm_title: 'Morning',
        user_approved_changes: true,
      };
      assert.equal(
        (await call('apply_published_edit', { ...confirm, content: 'Different' })).isError,
        true,
      );
      assert.equal(
        (await call('apply_published_edit', { ...confirm, user_approved_changes: false })).isError,
        true,
      );
      assert.equal(writes.length, 0);
      const applied = await call('apply_published_edit', confirm);
      assert.equal(JSON.parse(applied.content[0].text).verified, true);
      assert.equal((await call('apply_published_edit', confirm)).isError, true);
      assert.deepEqual(writes, [{ content: 'After.' }]);
    },
  );
}
