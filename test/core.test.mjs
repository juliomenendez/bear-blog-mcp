import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  Bear,
  coreVersion,
  createWriteGuard,
  newReviewContext,
  PublicError,
  runTool,
  toolsFor,
} from '../packages/core/src/index.ts';

const blog = { subdomain: 'sample', apiKey: 'test-only', mode: 'publish', uploads: true };

test('Core and server report the version of this release', async () => {
  for (const path of ['../package.json', '../packages/core/package.json']) {
    const manifest = JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
    assert.equal(coreVersion, manifest.version);
  }
});

test('Disabled tools reject direct calls before either upload or API access', async () => {
  let calls = 0;
  for (const [mode, tool, args] of [
    ['read', 'create_draft', { title: 'Example', content: 'Example' }],
    ['drafts', 'publish_draft', {}],
    ['drafts', 'preview_published_edit', {}],
    ['drafts', 'apply_published_edit', {}],
    ['publish', 'upload_photo', { user_requested_upload: true, image_base64: 'YQ==' }],
  ]) {
    const api = new Bear({ ...blog, mode, uploads: false }, async () => {
      calls++;
    });
    assert.ok(!toolsFor(api.policy).some((t) => t.name === tool));
    await assert.rejects(runTool(api, tool, args), /disabled/);
  }
  assert.equal(calls, 0);
});

test('Attachment-only hosts keep the same schema and enforcement without changing other hosts', async () => {
  const api = new Bear({ ...blog, attachmentOnly: true });
  const upload = (policy) => toolsFor(policy).find((t) => t.name === 'upload_photo').inputSchema;
  assert.deepEqual(upload(api.policy).required, ['file', 'user_requested_upload']);
  assert.equal(upload(api.policy).properties.image_base64, undefined);
  await assert.rejects(
    runTool(api, 'upload_photo', { user_requested_upload: true, image_base64: 'YQ==' }),
    /Missing required field file/,
  );
  await assert.rejects(
    runTool(api, 'upload_photo', { file: {}, user_requested_upload: true, image_base64: 'YQ==' }),
    /Unsupported field/,
  );
  assert.ok(upload(blog).properties.image_base64);
});

test('A shared guard refuses concurrent writes across clients and releases on failure', async () => {
  const guard = createWriteGuard();
  const pending = Promise.withResolvers();
  let attempts = 0;
  const send = async () => {
    attempts++;
    return pending.promise;
  };
  const first = new Bear(blog, send, guard);
  const second = new Bear(blog, send, guard);
  const args = { title: 'Hello', content: 'Body' };
  const writing = runTool(first, 'create_draft', args);
  await assert.rejects(runTool(second, 'create_draft', args), /in progress/);
  assert.equal(attempts, 1);
  pending.reject(new Error('connection closed'));
  await assert.rejects(writing, /uncertain/);
  await assert.rejects(runTool(second, 'create_draft', args), /uncertain/);
  assert.equal(attempts, 2);
});

test('An authenticated host can recreate a scoped review context between requests', async () => {
  const context = await newReviewContext(blog.subdomain, 'writer');
  const saved = {
    uid: 'p1',
    slug: 'hello',
    url: 'https://example.org/hello/',
    title: 'Hello',
    content: 'Before',
    publish: true,
    is_page: false,
    published_date: '2020-01-01T00:00:00Z',
    last_modified: 't1',
  };
  let patches = 0;
  const client = () =>
    new Bear(blog, async (_url, init) => {
      if (init.method === 'PATCH') {
        patches++;
        Object.assign(saved, JSON.parse(init.body), { last_modified: 't2' });
      }
      return Response.json(saved);
    });
  const edit = { uid: 'p1', expected_last_modified: 't1', content: 'After' };
  const { preview_id } = await runTool(client(), 'preview_published_edit', edit, context);
  const apply = { ...edit, preview_id, confirm_title: 'Hello', user_approved_changes: true };
  for (const changes of [{ user: 'other' }, { subdomain: 'another' }]) {
    await assert.rejects(
      runTool(client(), 'apply_published_edit', apply, { ...context, ...changes }),
      PublicError,
    );
  }
  assert.equal(patches, 0);
  const result = await runTool(client(), 'apply_published_edit', apply, { ...context });
  assert.equal(result.verified, true);
  assert.equal(patches, 1);
});

test('Invalid host settings fail before a client can issue a request', () => {
  for (const override of [
    { apiKey: undefined },
    { subdomain: '..' },
    { mode: 'read', uploads: true },
  ]) {
    assert.throws(() => new Bear({ ...blog, ...override }), PublicError);
  }
});
