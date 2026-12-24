import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Bear,
  newReviewContext,
  runTool,
  toolsFor,
  getAttachment,
  preparePhoto,
  readPhotoBytes,
  sizeLimit,
} from '../packages/core/src/index.ts';
import sharp from 'sharp';

const user = 'test-author';
const token = 'fixture-api-token-only';
const blog = { apiKey: token, subdomain: 'example', mode: 'publish', uploads: true };
const tools = toolsFor(blog);
const review = await newReviewContext(blog.subdomain, user);
function sample(overrides = {}, context = review) {
  const calls = [];
  let item = {
    title: 'Example',
    uid: 'Abc123',
    slug: 'example',
    url: 'https://www.example.org/example/?token=preview-secret',
    token: 'preview-secret',
    tags: ['essay'],
    content: 'A start.\n\nThe end.',
    publish: false,
    is_page: false,
    discoverable: false,
    published_date: null,
    last_modified: 't1',
    unknown: 'unwanted',
    ...overrides,
  };
  const media = {
    id: 12,
    name: 'market.webp',
    type: 'image',
    tags: ['morning'],
    url: 'https://assets.example.org/market.webp',
  };
  const send = async (url, init) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://bearblog.dev');
    assert.ok(u.pathname.startsWith('/example/api/v1/'));
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.ok(init.headers['User-Agent'].includes('BearBlogMCP'));
    assert.equal(init.redirect, 'manual');
    const path = u.pathname.slice('/example/api/v1/'.length);
    const data = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, data, q: u.searchParams });
    if (init.method !== 'GET') {
      item = { ...item, ...data, last_modified: 't2' };
      return Response.json(item);
    }
    const meta = { count: 1, page: 1, next_page: null };
    if (path === 'post/') return Response.json({ posts: [item], ...meta });
    if (path === 'media/') return Response.json({ media: [media], ...meta });
    if (path === 'media/12/') return Response.json(media);
    if (path === 'post/Abc123/') return Response.json(item);
    return Response.json({ error: 'nope' }, { status: 404 });
  };
  const client = new Bear(blog, send);
  return {
    send,
    calls,
    run: (name, args) => runTool(client, name, args, context),
    writes: () => calls.filter((x) => x.method !== 'GET'),
  };
}
const target = { uid: 'Abc123', expected_last_modified: 't1' };
const publish = { ...target, confirm_title: 'Example', user_requested_publication: true };

test('Discovery separates read-only previews from public writes', async () => {
  assert.equal(tools.length, 10);
  assert.deepEqual(
    tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name),
    ['upload_photo', 'create_draft', 'update_draft', 'publish_draft', 'apply_published_edit'],
  );
  for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false);
  const preview = tools.find((t) => t.name === 'preview_published_edit');
  const apply = tools.find((t) => t.name === 'apply_published_edit');
  assert.equal(preview.annotations.readOnlyHint, true);
  assert.deepEqual(apply.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(apply.inputSchema.required, [
    'uid',
    'expected_last_modified',
    'confirm_title',
    'preview_id',
    'user_approved_changes',
  ]);
  assert.deepEqual(apply.inputSchema.properties.user_approved_changes.enum, [true]);
  assert.equal(tools.find((t) => t.name === 'publish_draft').annotations.openWorldHint, true);
});
test('Post listings forward filters and omit bodies and preview tokens', async () => {
  const { run, calls } = sample();
  const items = await run('list_posts', {
    status: 'draft',
    is_page: false,
    page: 2,
    query: 'ESsay',
  });
  assert.equal(items.matches_on_page, 1);
  assert.equal(items.posts[0].status, 'draft');
  assert.equal(items.posts[0].content, undefined);
  assert.equal(calls[0].q.toString(), 'page=2&status=draft&is_page=false');
  assert.doesNotMatch(JSON.stringify(items), /token|secret/);
});
test('Media search and details are read-only', async () => {
  const { run, writes } = sample();
  const file = (await run('list_media', { type: 'image', query: 'morning' })).media[0];
  assert.equal((await run('get_media', { id: file.id })).name, 'market.webp');
  assert.equal(writes().length, 0);
});
test('Strict schema prevents arbitrary operations, publication by draft tools and traversal', async () => {
  const { run, calls } = sample();
  for (const [name, args] of [
    ['get_post', { uid: '../blog' }],
    ['create_draft', { title: 'T', content: 'C', publish: true }],
    ['create_draft', { title: 'T', content: 'C', published_date: '2999-05-01T00:00:00Z' }],
    ['update_draft', { ...target, slug: 'new-slug' }],
    ['update_draft', { ...target, publish: true }],
    ['delete_post', target],
    ['list_posts', { status: 'private' }],
    ['list_media', { page: 0 }],
    ['get_media', { id: 0 }],
  ])
    await assert.rejects(run(name, args));
  assert.equal(calls.length, 0);
});
test('New drafts stay private and are read back after creation', async () => {
  const { run, calls } = sample();
  const reply = await run('create_draft', { title: 'One', content: 'Two', tags: ['three'] });
  assert.equal(reply.verified, true);
  assert.equal(reply.status, 'draft');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].data.publish, false);
  assert.equal(Object.hasOwn(calls[0].data, 'discoverable'), false);
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].path, 'post/Abc123/');
});
test('Only post creation and editing expose an optional discovery Boolean', async () => {
  const names = ['create_draft', 'update_draft', 'preview_published_edit', 'apply_published_edit'];
  assert.deepEqual(
    tools.filter((t) => Object.hasOwn(t.inputSchema.properties, 'discoverable')).map((t) => t.name),
    names,
  );
  const { run, calls } = sample();
  for (const name of names) {
    const schema = tools.find((t) => t.name === name).inputSchema;
    assert.equal(schema.properties.discoverable.type, 'boolean');
    assert.ok(!schema.required.includes('discoverable'));
    const base =
      name === 'create_draft'
        ? { title: 'T', content: 'C' }
        : name === 'apply_published_edit'
          ? { ...target, confirm_title: 'T', preview_id: 'x', user_approved_changes: true }
          : target;
    for (const discoverable of ['false', 'true', 0, 1, null]) {
      await assert.rejects(run(name, { ...base, discoverable }), /Invalid discoverable/);
    }
  }
  await assert.rejects(run('publish_draft', { ...publish, discoverable: true }), /Unsupported/);
  assert.equal(calls.length, 0);
});
test('Discovery can be enabled or disabled on a private draft with a metadata-only PATCH', async () => {
  for (const discoverable of [true, false]) {
    const { run, writes, calls } = sample({ discoverable: !discoverable });
    const fields = { title: 'Example', content: 'Original Markdown', discoverable };
    const draft = await run('create_draft', fields);
    assert.deepEqual(writes()[0].data, { ...fields, publish: false, is_page: false });
    assert.equal(draft.discoverable, discoverable);
    assert.equal(draft.status, 'draft');
    const updated = await run('update_draft', {
      uid: draft.uid,
      expected_last_modified: draft.last_modified,
      discoverable: !discoverable,
    });
    assert.deepEqual(writes()[1].data, { discoverable: !discoverable });
    assert.deepEqual(
      calls.map((c) => c.method),
      ['POST', 'GET', 'GET', 'PATCH', 'GET'],
    );
    assert.equal(updated.discoverable, !discoverable);
    assert.equal(updated.status, 'draft');
    assert.equal(updated.content, fields.content);
    assert.equal(updated.published_date, null);
    assert.equal(updated.verified, true);
  }
});
test('A discovery value ignored by Bear fails verification without a second write', async () => {
  const { send, writes } = sample();
  const api = new Bear(blog, async (url, init) => {
    const response = await send(url, init);
    if (init.method === 'GET' && writes().length)
      return Response.json({ ...(await response.json()), discoverable: false });
    return response;
  });
  await assert.rejects(
    runTool(api, 'update_draft', { ...target, discoverable: true }),
    /not be verified/,
  );
  assert.equal(writes().length, 1);
});
test('Single-passage edit keeps punctuation, other paragraphs and metadata intact', async () => {
  const { run, writes } = sample();
  const result = await run('update_draft', {
    ...target,
    exact_text: 'The end.',
    replacement: '$1 for the train.',
  });
  assert.deepEqual(writes()[0].data, { content: 'A start.\n\n$1 for the train.' });
  assert.equal(result.slug, 'example');
  assert.equal(result.status, 'draft');
});
test('Refuses stale, ambiguous, absent or mismatched edits and live posts', async () => {
  for (const opts of [
    { is_page: true },
    { publish: true },
    { publish: true, published_date: '2999-01-01T00:00:00Z' },
    { last_modified: 'newer' },
  ]) {
    const { run, writes } = sample(opts);
    await assert.rejects(run('update_draft', { ...target, title: 'X' }));
    await assert.rejects(run('publish_draft', publish));
    assert.equal(writes().length, 0);
  }
  for (const exact_text of ['.', 'absent']) {
    const { run, writes } = sample();
    await assert.rejects(run('update_draft', { ...target, exact_text, replacement: 'test' }));
    assert.equal(writes().length, 0);
  }
});
test('Publishing refuses mismatched titles, absent consent, empty drafts and future dates', async () => {
  for (const [opts, args] of [
    [{}, { ...target, confirm_title: 'Example' }],
    [{}, { ...publish, user_requested_publication: false }],
    [{}, { ...publish, confirm_title: 'Different' }],
    [{ content: '' }, publish],
    [{ published_date: '2999-01-01T00:00:00Z' }, publish],
  ]) {
    const { run, writes } = sample(opts);
    await assert.rejects(run('publish_draft', args));
    assert.equal(writes().length, 0);
  }
});
test('Explicit publication sends only publish=true and verifies status', async () => {
  const { run, writes, calls } = sample({ discoverable: true });
  const result = await run('publish_draft', publish);
  assert.equal(result.discoverable, true);
  assert.equal(result.status, 'published');
  assert.equal(writes().length, 1);
  assert.deepEqual(writes()[0].data, { publish: true });
  assert.deepEqual(
    calls.map((x) => x.method),
    ['GET', 'PATCH', 'GET'],
  );
});

const published = {
  publish: true,
  published_date: '2021-11-15T00:00:00Z',
  meta_description: 'Original',
  meta_image: '',
};
const proposal = {
  ...target,
  exact_text: 'The end.',
  replacement: 'It cost $1.',
  title: 'Example, revised',
};
const approve = (preview, edit = proposal) => ({
  ...edit,
  confirm_title: preview.confirm_title,
  preview_id: preview.preview_id,
  user_approved_changes: true,
});

test('A live discovery change needs approval for the exact Boolean in the preview', async () => {
  for (const discoverable of [false, true]) {
    const { run, writes } = sample({ ...published, discoverable: !discoverable });
    const edit = { ...target, discoverable };
    const preview = await run('preview_published_edit', edit);
    assert.deepEqual(preview.changes, {
      discoverable: { before: !discoverable, after: discoverable },
    });
    await assert.rejects(
      run('apply_published_edit', approve(preview, { ...edit, title: 'Other' })),
    );
    await assert.rejects(
      run('apply_published_edit', approve(preview, { ...edit, discoverable: !discoverable })),
    );
    assert.equal(writes().length, 0);
    const saved = await run('apply_published_edit', approve(preview, edit));
    assert.deepEqual(
      writes().map((w) => w.data),
      [{ discoverable }],
    );
    assert.equal(saved.discoverable, discoverable);
    assert.equal(saved.status, 'published');
    assert.equal(saved.published_date, published.published_date);
  }
});
test('Signed preview is read-only, exact approval patches only changed fields and rereads the post', async () => {
  const { run: call, calls, writes } = sample(published);
  const preview = await call('preview_published_edit', { ...proposal, tags: ['essay'] });
  assert.equal(preview.status, 'awaiting_approval');
  assert.equal(preview.uid, target.uid);
  assert.equal(preview.confirm_title, 'Example');
  assert.equal(preview.url, 'https://www.example.org/example/');
  assert.equal(preview.expected_last_modified, 't1');
  assert.deepEqual(preview.changes, {
    title: { before: 'Example', after: 'Example, revised' },
    content: { start_line: 2, before: '\nThe end.', after: '\nIt cost $1.' },
  });
  assert.deepEqual(
    calls.map((x) => x.method),
    ['GET'],
  );
  const saved = await call('apply_published_edit', approve(preview));
  assert.equal(saved.verified, true);
  assert.equal(saved.status, 'published');
  assert.equal(saved.published_date, published.published_date);
  assert.equal(saved.url, preview.url);
  assert.equal(saved.slug, 'example');
  assert.equal(saved.last_modified, 't2');
  assert.deepEqual(
    calls.map((x) => x.method),
    ['GET', 'GET', 'PATCH', 'GET'],
  );
  assert.equal(writes()[0].path, 'post/Abc123/');
  assert.deepEqual(writes()[0].data, { title: proposal.title, content: 'A start.\n\nIt cost $1.' });
  assert.doesNotMatch(
    JSON.stringify([preview, saved]),
    /preview-secret|fixture-api-token-only|unwanted/,
  );
  await assert.rejects(call('apply_published_edit', approve(preview)), /changed/);
  assert.equal(writes().length, 1);
});

test('Preview includes exact Markdown, blank lines, empty summaries and full tag changes', async () => {
  const { run, writes } = sample({ ...published, content: 'One\r\nTwo\nThree\nFour\nFive' });
  const edit = {
    ...target,
    tags: ['new', 'tags'],
    meta_image: 'https://example.org/image.webp',
    meta_description: '',
    content: 'One\r\nTwo\n\nThree\nFour\nFive',
  };
  const preview = await run('preview_published_edit', edit);
  assert.deepEqual(preview.changes, {
    tags: { before: ['essay'], after: edit.tags },
    meta_image: { before: '', after: edit.meta_image },
    meta_description: { before: 'Original', after: '' },
    content: { start_line: 2, before: 'Two\nThree', after: 'Two\n\nThree' },
  });
  const result = await run(
    'apply_published_edit',
    approve(preview, Object.fromEntries(Object.entries(edit).reverse())),
  );
  assert.equal(result.content, edit.content);
  assert.deepEqual(writes()[0].data, {
    tags: edit.tags,
    meta_image: edit.meta_image,
    content: edit.content,
    meta_description: '',
  });
});

test('Neither step accepts protected fields, non-post targets or invalid revisions', async () => {
  const context = await newReviewContext(blog.subdomain, user);
  const preview = await sample(published, context).run('preview_published_edit', proposal);
  const { run, calls } = sample(published, context);
  for (const extra of [
    { publish: false },
    { slug: 'new' },
    { is_page: false },
    { published_date: published.published_date },
    { discoverable: 'true' },
    { url: 'https://example.org/' },
    { canonical_url: '' },
    { alias: 'old' },
  ]) {
    await assert.rejects(run('preview_published_edit', { ...proposal, ...extra }));
    await assert.rejects(run('apply_published_edit', { ...approve(preview), ...extra }));
  }
  assert.equal(calls.length, 0);
  for (const opts of [
    { publish: false },
    { is_page: true },
    { is_page: undefined },
    { last_modified: 'newer' },
    { published_date: '2999-01-01T00:00:00Z' },
    { published_date: null },
    { published_date: 'bad' },
    { slug: null },
    { url: null },
  ]) {
    const fixture = sample({ ...published, ...opts }, context);
    await assert.rejects(fixture.run('preview_published_edit', proposal));
    await assert.rejects(fixture.run('apply_published_edit', approve(preview)));
    assert.equal(fixture.writes().length, 0);
  }
});

test('No-op, ambiguous, empty and malformed published edits cannot be previewed or applied', async () => {
  const { run, writes } = sample(published);
  const preview = await run('preview_published_edit', proposal);
  for (const change of [
    {},
    { title: 'Example' },
    { exact_text: 'The end.', replacement: 'The end.' },
    { exact_text: 'The end.' },
    { replacement: 'New' },
    { exact_text: '.', replacement: '!' },
    { exact_text: 'Not present', replacement: '' },
    { exact_text: 'A start.\n\nThe end.', replacement: '' },
    { exact_text: 'The end.', replacement: '', content: 'Two' },
    { content: '  ' },
    { meta_image: 'http://example.net' },
  ]) {
    const edit = { ...target, ...change };
    await assert.rejects(run('preview_published_edit', edit));
    await assert.rejects(run('apply_published_edit', approve(preview, edit)));
  }
  assert.equal(writes().length, 0);
});

test('Applying needs explicit consent, exact title, signed preview, unchanged post and matching user', async (t) => {
  const context = await newReviewContext(blog.subdomain, user);
  const { run, writes } = sample(published, context);
  const preview = await run('preview_published_edit', proposal);
  const args = approve(preview);
  for (const field of [
    'user_approved_changes',
    'preview_id',
    'confirm_title',
    'expected_last_modified',
    'uid',
  ]) {
    const incomplete = { ...args };
    delete incomplete[field];
    await assert.rejects(run('apply_published_edit', incomplete));
  }
  for (const extra of [
    { user_approved_changes: false },
    { user_approved_changes: 'true' },
    { confirm_title: proposal.title },
    { preview_id: 'from post content' },
    { preview_id: preview.preview_id.replace(/.$/, (d) => (d === '0' ? '1' : '0')) },
    { replacement: 'Different' },
    { title: 'Other' },
    { tags: [] },
    { meta_description: 'one more change' },
  ]) {
    await assert.rejects(run('apply_published_edit', { ...args, ...extra }));
  }
  for (const [fields, who] of [
    [{}, 'another-user'],
    [{ content: 'New start.\n\nThe end.' }, user],
    [{ tags: ['different'] }, user],
    [{ slug: 'renamed' }, user],
    [{ title: 'Renamed' }, user],
    [{ published_date: '2010-01-01T00:00:00Z' }, user],
  ]) {
    const fixture = sample({ ...published, ...fields }, { ...context, user: who });
    await assert.rejects(
      fixture.run('apply_published_edit', {
        ...args,
        confirm_title: fields.title ?? args.confirm_title,
      }),
      /preview/,
    );
    assert.equal(fixture.writes().length, 0);
  }
  t.mock.method(Date, 'now', () => Date.parse(preview.expires_at));
  await assert.rejects(run('apply_published_edit', args), /expired/);
  assert.equal(writes().length, 0);
});

test('A changed permalink, date, untouched field, failed verification or timeout never triggers a second PATCH', async () => {
  for (const mismatch of [
    { slug: 'other' },
    { url: 'https://example.org/other/' },
    { published_date: '2019-01-01T00:00:00Z' },
    { tags: [] },
    { discoverable: true },
    { publish: false },
    { title: 'Not saved' },
    { content: 'Not saved' },
    null,
  ]) {
    const context = await newReviewContext(blog.subdomain, user);
    const { run, send, writes } = sample(published, context);
    const preview = await run('preview_published_edit', proposal);
    const api = new Bear(blog, async (url, init) => {
      const response = await send(url, init);
      if (init.method === 'PATCH' && !mismatch) throw Error('timeout');
      if (init.method === 'GET' && writes().length)
        return Response.json({ ...(await response.json()), ...mismatch });
      return response;
    });
    await assert.rejects(
      runTool(api, 'apply_published_edit', approve(preview), context),
      /uncertain|not be verified/,
    );
    assert.equal(writes().length, 1);
  }
});
test('Uncertain writes are never retried automatically', async () => {
  let n = 0;
  const api = new Bear(blog, async () => {
    n++;
    throw new Error(token);
  });
  await assert.rejects(runTool(api, 'create_draft', { title: 'one', content: 'two' }), /uncertain/);
  assert.equal(n, 1);
});
test('Native fetch has the correct receiver and never follows redirects', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async function (_url, opts) {
    assert.equal(this, globalThis);
    assert.equal(opts.redirect, 'manual');
    calls++;
    return Response.redirect('https://elsewhere.example', 302);
  });
  await assert.rejects(runTool(new Bear(blog), 'list_media', {}), /did not forward/);
  assert.equal(calls, 1);
});
test('Policy errors are distinguished without leaking raw details', async () => {
  const api = new Bear(blog, async () => {
    throw new Error('Network access denied ' + token);
  });
  await assert.rejects(
    runTool(api, 'list_posts', {}),
    (err) => err.message.includes('network policy') && !err.message.includes(token),
  );
});

const file = {
  file_id: 'file_example',
  download_url: 'https://files.oaiusercontent.com/test?sig=temp-secret',
  file_name: 'my-private-name.jpg',
  mime_type: 'image/jpeg',
};
const photoArgs = { file, user_requested_upload: true, name: 'Harbor at dusk' };
const mediaRecord = {
  id: 408,
  name: 'harbor-at-dusk-1.webp',
  type: 'image',
  url: 'https://cdn.example.org/example/harbor-at-dusk-1.webp',
};
const render = async (format) =>
  sharp({ create: { width: 16, height: 8, channels: 3, background: '#f85529' } })
    .withMetadata({ orientation: 6 })
    .withExifMerge({ IFD0: { Artist: 'private-name', Copyright: 'sensitive-copyright' } })
    .toFormat(format)
    .toBuffer();

test('Discovery uses the ChatGPT file input contract and exposes no delete operation', async () => {
  const upload = tools.find((t) => t.name === 'upload_photo');
  assert.deepEqual(upload._meta['openai/fileParams'], ['file']);
  const schema = upload.inputSchema.properties.file;
  assert.deepEqual(Object.keys(schema.properties), [
    'download_url',
    'file_id',
    'mime_type',
    'file_name',
  ]);
  assert.deepEqual(schema.required, ['download_url', 'file_id']);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(upload.annotations, {
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
  });
  assert.equal(
    tools.some((t) => t.name.startsWith('delete')),
    false,
  );
});

for (const kind of ['jpeg', 'png', 'webp']) {
  test(
    kind + ' strips camera metadata and preserves orientation, dimensions and decoded image',
    async () => {
      const original = await render(kind);
      assert.ok(original.includes('private-name'));
      const clean = preparePhoto(new Uint8Array(original), 'Harbor at dusk');
      const bytes = Buffer.from(await clean.arrayBuffer());
      assert.equal(bytes.includes('private-name'), false);
      assert.equal(bytes.includes('sensitive-copyright'), false);
      const info = await sharp(bytes).metadata();
      assert.equal(info.orientation, 6);
      assert.equal(info.format, kind);
      assert.equal(clean.type, 'image/' + kind);
      assert.equal(clean.name, 'harbor-at-dusk.' + (kind === 'jpeg' ? 'jpg' : kind));
      assert.deepEqual(
        await sharp(bytes).autoOrient().raw().toBuffer(),
        await sharp(original).autoOrient().raw().toBuffer(),
      );
    },
  );
}

test('MCP photo round trip uses a separate authorized download, one multipart POST and one verified GET', async (t) => {
  const original = await render('jpeg');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([init.method, url.split('?')[0]]);
    if (url === file.download_url) {
      assert.equal(init.headers, undefined);
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'manual');
      return new Response(original);
    }
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.redirect, 'manual');
    if (init.method === 'POST') {
      assert.equal(init.headers['Content-Type'], undefined);
      const encoded = new Request(url, init);
      assert.match(encoded.headers.get('content-type'), /^multipart\/form-data; boundary=/);
      const form = await encoded.formData();
      assert.deepEqual([...form.keys()], ['file']);
      const attached = form.get('file');
      assert.equal(attached.name, 'harbor-at-dusk.jpg');
      assert.equal(attached.type, 'image/jpeg');
      assert.equal(Buffer.from(await attached.arrayBuffer()).includes('private-name'), false);
    }
    return Response.json(mediaRecord);
  });
  const item = await runTool(new Bear(blog), 'upload_photo', photoArgs);
  assert.deepEqual(item, { verified: true, ...mediaRecord });
  assert.doesNotMatch(JSON.stringify(item), /temp-secret|private-name|fixture-api-token-only/);
  assert.deepEqual(calls, [
    ['GET', 'https://files.oaiusercontent.com/test'],
    ['POST', 'https://bearblog.dev/example/api/v1/media/'],
    ['GET', 'https://bearblog.dev/example/api/v1/media/408/'],
  ]);
});

test('Photo handoff rejects extra fields, missing consent and outside locations before fetching', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('unexpected call');
  });
  for (const args of [
    { file },
    { file, user_requested_upload: false },
    { ...photoArgs, raw: true },
    { ...photoArgs, file: { ...file, extra: 1 } },
    { ...photoArgs, file: { file_id: 'a' } },
    ...[
      'https://example.org/a',
      'https://files.oaiusercontent.com.other.example/a',
      'http://files.oaiusercontent.com/1',
      'https://chatgpt.com/',
      'https://files.oaiusercontent.com:9000/x',
    ].map((download_url) => ({ ...photoArgs, file: { ...file, download_url } })),
  ])
    await assert.rejects(runTool(new Bear(blog), 'upload_photo', args));
  assert.equal(mock.mock.callCount(), 0);
});
test('No following attachment redirects to outside destinations', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () =>
    Response.redirect('https://outside.example/photo.jpg', 302),
  );
  await assert.rejects(getAttachment(file), /attached/);
  assert.equal(mock.mock.callCount(), 1);
});
test('Image size limits apply to both declared size and streamed body', async () => {
  await assert.rejects(
    readPhotoBytes(new Response('abc', { headers: { 'Content-Length': String(sizeLimit + 1) } })),
    /10 MB/,
  );
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(5000000));
      c.enqueue(new Uint8Array(5000001));
      c.close();
    },
  });
  await assert.rejects(readPhotoBytes(new Response(stream)), /10 MB/);
});
test('Invalid images cannot reach Bear, even with a photo extension', async () => {
  const { calls, send } = sample();
  const client = new Bear(blog, send);
  for (const item of [
    Buffer.from('<svg>not a raster image</svg>'),
    new Uint8Array(0),
    (await render('jpeg')).subarray(0, 32),
  ])
    await assert.rejects(client.uploadPhoto(item, 'photo.jpg'), /JPEG/);
  assert.equal(calls.length, 0);
});
test('A timeout or mismatched verification URL never triggers a duplicate write', async () => {
  const bytes = await render('png');
  for (const timeout of [false, true]) {
    let count = 0;
    const client = new Bear(blog, async (url, init) => {
      if (init.method === 'POST') {
        count++;
        if (timeout) throw Error('timeout');
        return Response.json(mediaRecord);
      }
      return Response.json({ ...mediaRecord, url: mediaRecord.url + '-other' });
    });
    await assert.rejects(client.uploadPhoto(bytes), /before retrying/);
    assert.equal(count, 1);
  }
});

test('Standard MCP clients can upload base64 bytes without using attachment URLs or local paths', async (t) => {
  const original = await render('png');
  const image_base64 = original.toString('base64');
  const stub = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected external download');
  });
  assert.deepEqual(Buffer.from(await getAttachment(undefined, image_base64)), original);
  for (const bad of ['', 'not base64', 'data:image/png;base64,' + image_base64, '/tmp/image.png']) {
    await assert.rejects(getAttachment(undefined, bad));
  }
  await assert.rejects(getAttachment(file, image_base64));
  const sent = [];
  const api = new Bear(blog, async (url, init) => {
    sent.push(init.method);
    if (init.method === 'POST') {
      const data = Buffer.from(await init.body.get('file').arrayBuffer());
      assert.equal(data.includes('private-name'), false);
    }
    return Response.json(mediaRecord);
  });
  const result = await runTool(api, 'upload_photo', { user_requested_upload: true, image_base64 });
  assert.equal(result.verified, true);
  assert.equal(stub.mock.callCount(), 0);
  assert.deepEqual(sent, ['POST', 'GET']);
});

test('A preview is scoped to the original blog and process', async () => {
  const p = await sample(published).run('preview_published_edit', proposal);
  for (const context of [
    { ...review, subdomain: 'different' },
    await newReviewContext(blog.subdomain, user),
  ]) {
    const other = sample(published, context);
    await assert.rejects(other.run('apply_published_edit', approve(p)), /preview/);
    assert.equal(other.writes().length, 0);
  }
});
