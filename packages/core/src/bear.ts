import { preparePhoto } from './photo.ts';
import {
  coreVersion,
  createWriteGuard,
  PublicError,
  validateBlog,
  type Blog,
  type Policy,
} from './config.ts';
import { previewEdit, verifyApproval, type Approval, type ReviewContext } from './review.ts';

export type Fields = Record<string, unknown>;
export function record(raw: unknown): raw is Fields {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw);
}

const postFields = [
  'uid',
  'title',
  'slug',
  'url',
  'tags',
  'publish',
  'published_date',
  'last_modified',
  'is_page',
  'meta_description',
  'meta_image',
  'canonical_url',
  'alias',
  'class_name',
  'lang',
  'discoverable',
];
const mediaFields = ['id', 'name', 'url', 'tags', 'type', 'created_at'];
const uidPattern = /^[a-zA-Z0-9_-]{1,128}$/;

function requireUid(value: unknown): string {
  if (typeof value !== 'string' || !uidPattern.test(value))
    throw new PublicError('Use a stable post UID from list_posts.');
  return value;
}
function safeFields(raw: unknown, keep: string[]): Fields {
  if (!record(raw)) throw new PublicError('Bear returned an unexpected record.');
  // Explicit allowlist. Do not expose a draft token, preview URL, or future fields.
  const result: Fields = {};
  for (const field of keep) {
    const value = raw[field];
    if (field === 'tags') {
      if (Array.isArray(value)) result.tags = value.filter((x) => typeof x === 'string');
    } else if (
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      typeof value === 'number' ||
      value === null
    )
      result[field] = value;
  }
  if (typeof result.url === 'string') result.url = result.url.split(/[?#]/)[0];
  return result;
}

function post(raw: unknown, includeContent = true) {
  const item = safeFields(raw, includeContent ? [...postFields, 'content'] : postFields);
  requireUid(item.uid);
  if (typeof item.publish !== 'boolean' || typeof item.title !== 'string') {
    throw new PublicError('Missing post title or publication state. Check the post in Bear.');
  }
  item.status =
    item.publish === false
      ? 'draft'
      : typeof item.published_date === 'string' && Date.parse(item.published_date) > Date.now()
        ? 'scheduled'
        : 'published';
  return item;
}

// Resolve a passage against the same checked revision that will be saved.
// Only explicitly editable fields are ever sent to Bear.
function editFields(live: Fields, input: Fields, kind: 'draft' | 'published') {
  const { exact_text, replacement, ...fields } = input;
  if (exact_text !== undefined || replacement !== undefined) {
    if (
      typeof exact_text !== 'string' ||
      !exact_text ||
      typeof replacement !== 'string' ||
      fields.content !== undefined
    )
      throw new PublicError('Provide both exact_text and replacement, without content.');
    const before = String(live.content);
    const at = before.indexOf(exact_text);
    if (at === -1 || before.lastIndexOf(exact_text) !== at)
      throw new PublicError('The passage must occur exactly once. Read the post again.');
    fields.content = before.slice(0, at) + replacement + before.slice(at + exact_text.length);
  }
  const allowed = ['title', 'content', 'tags', 'meta_description', 'meta_image', 'discoverable'];
  if (kind === 'draft') allowed.push('published_date');
  const changes: Fields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!allowed.includes(k)) throw new PublicError('Unsupported edit field.');
    if (k === 'content' && (typeof v !== 'string' || !v.trim() || v.length > 400000))
      throw new PublicError('The resulting post would be empty or too long.');
    if (kind === 'published' && JSON.stringify(live[k]) === JSON.stringify(v)) continue;
    changes[k] = v;
  }
  if (!Object.keys(changes).length)
    throw new PublicError('Specify at least one change to the post.');
  return changes;
}

export class Bear {
  readonly policy: Readonly<Policy>;
  readonly subdomain: string;
  readonly withWriteGuard: ReturnType<typeof createWriteGuard>;
  private userAgent: string;
  private token: string;
  private root: string;
  private send: typeof fetch;
  constructor(
    settings: Blog,
    send: typeof fetch = globalThis.fetch.bind(globalThis),
    guard = createWriteGuard(),
  ) {
    const blog = validateBlog(settings);
    this.policy = Object.freeze({
      mode: blog.mode,
      uploads: blog.uploads,
      attachmentOnly: blog.attachmentOnly,
    });
    this.subdomain = blog.subdomain;
    this.withWriteGuard = guard;
    this.userAgent = blog.userAgent ?? 'BearBlogMCP/' + coreVersion;
    this.token = blog.apiKey;
    this.root = 'https://bearblog.dev/' + encodeURIComponent(blog.subdomain) + '/api/v1/';
    this.send = send;
  }

  private async request(path: string, fields?: Fields | FormData): Promise<Fields> {
    const uploading = fields instanceof FormData;
    if (fields && (this.policy.mode === 'read' || (uploading && !this.policy.uploads)))
      throw new PublicError('This write is disabled.');
    const method = !fields ? 'GET' : path === 'post/' || uploading ? 'POST' : 'PATCH';
    const headers: Record<string, string> = {
      Authorization: 'Bearer ' + this.token,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
      'Cache-Control': 'no-store',
    };
    if (fields && !uploading) headers['Content-Type'] = 'application/json';
    const uncertain = uploading
      ? 'The upload result is uncertain. Check Bear media for the filename before retrying.'
      : 'The write result is uncertain. Check the draft and published posts in Bear before retrying.';
    let res: Response;
    try {
      res = await this.send(this.root + path, {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(uploading ? 25000 : 12000),
        body: uploading ? fields : fields === undefined ? undefined : JSON.stringify(fields),
      });
    } catch (cause) {
      if (fields) throw new PublicError(uncertain);
      // Classify transport problems without ever returning an upstream message, URL or credential.
      const detail = cause instanceof Error ? cause.name + ' ' + cause.message : 'unknown';
      const category =
        [
          ['timeout', 'timed out|timeout|time limit|aborted'],
          [
            'network policy',
            'blocked|not allowed|access denied|disallowed|egress|forbidden|network access|restricted|permission',
          ],
          ['runtime binding', 'illegal invocation|incorrect.*this|not a function'],
          ['request format', 'invalid url|invalid header|unsupported|not supported'],
          [
            'transport',
            'connection|network error|connect|tls|certificate|ssl|dns|resolve|fetch failed|socket|disconnect',
          ],
          ['worker limit', 'too many|quota|exceeded'],
          ['type error', 'typeerror'],
        ].find(([, pattern]) => new RegExp(pattern, 'i').test(detail))?.[0] ??
        'unexpected network error';
      throw new PublicError(
        'Could not reach Bear Blog (' + category + '). Check the connection and try again.',
      );
    }
    if (res.status >= 300 && res.status < 400)
      throw new PublicError('Bear returned a redirect. The connector did not forward credentials.');
    if (!res.ok) {
      const secs = res.headers.get('retry-after');
      const messages: Record<number, string> = {
        400: uploading
          ? 'Bear did not accept this image. Check the format and size.'
          : 'Bear rejected the request. Check the fields and date format.',
        401: 'The API key was rejected. Check the API key and subdomain.',
        403: 'Bear denied access. Check your Posts and Media permissions.',
        404: 'Bear could not find the requested item. Refresh the listing before continuing.',
        413: 'The request is too large for Bear.',
        429:
          'Bear rate limit reached. ' +
          (secs && /^\d+$/.test(secs) ? 'Wait ' + secs + ' seconds.' : 'Try again later.'),
      };
      throw new PublicError(
        messages[res.status] || (fields ? uncertain : 'Bear returned HTTP ' + res.status + '.'),
      );
    }
    const raw: unknown = await res.json().catch(() => null);
    if (!record(raw))
      throw new PublicError(fields ? uncertain : 'Bear returned an unexpected response.');
    return raw;
  }

  async list(kind: 'posts' | 'media', options: Fields = {}) {
    const qs = new URLSearchParams({ page: String(options.page ?? 1) });
    const filters = kind === 'posts' ? ['status', 'is_page'] : ['type'];
    for (const name of filters)
      if (options[name] !== undefined) qs.set(name, String(options[name]));
    const response = await this.request((kind === 'posts' ? 'post/' : 'media/') + '?' + qs);
    const result = response[kind];
    if (!Array.isArray(result) || !Number.isSafeInteger(response.count)) {
      throw new PublicError('Bear returned an incomplete list.');
    }
    const query = String(options.query || '')
      .trim()
      .toLowerCase();
    const rows = result
      .map((item) => (kind === 'posts' ? post(item, false) : safeFields(item, mediaFields)))
      .filter(
        (item) =>
          !query ||
          [
            item.title,
            item.slug,
            item.name,
            item.url,
            ...(Array.isArray(item.tags) ? item.tags : []),
          ].some((value) => typeof value === 'string' && value.toLowerCase().includes(query)),
      );
    return {
      count: Number(response.count),
      page: Number(response.page),
      next_page: Number.isSafeInteger(response.next_page) ? Number(response.next_page) : null,
      ...(query ? { matches_on_page: rows.length, count_includes_nonmatches: true } : {}),
      [kind]: rows,
    };
  }

  async get(uid: unknown) {
    const row = post(await this.request('post/' + requireUid(uid) + '/'));
    if (row.uid !== uid || typeof row.content !== 'string')
      throw new PublicError('Could not verify the requested post with Bear.');
    return row;
  }

  async media(id: unknown) {
    if (!Number.isSafeInteger(id) || Number(id) < 1)
      throw new PublicError('Use a positive media ID.');
    const item = safeFields(await this.request('media/' + id + '/'), mediaFields);
    if (String(item.id) !== String(id))
      throw new PublicError('Bear returned a different media item.');
    return item;
  }

  async uploadPhoto(bytes: Uint8Array, name?: unknown) {
    const image = preparePhoto(bytes, name);
    const form = new FormData();
    form.append('file', image, image.name);
    const saved = await this.request('media/', form);
    try {
      if (!Number.isSafeInteger(saved.id) || typeof saved.url !== 'string') throw new Error();
      const item = await this.media(saved.id);
      if (item.type !== 'image' || item.url !== saved.url || !saved.url.startsWith('https://'))
        throw new Error();
      return { verified: true, ...item };
    } catch {
      throw new PublicError(
        'Bear accepted the photo but its media record could not be verified. Inspect recent media before retrying.',
      );
    }
  }

  private async checkedDraft(uid: unknown, modified: unknown) {
    const live = await this.get(uid);
    if (live.publish !== false || live.is_page !== false) {
      throw new PublicError(
        'This tool only accepts unpublished post drafts. Pages and scheduled posts are read-only.',
      );
    }
    if (typeof modified !== 'string' || !modified || live.last_modified !== modified) {
      throw new PublicError(
        'The draft changed. Read it again and reconcile the edits before continuing.',
      );
    }
    return live;
  }

  private async save(
    uid: string | null,
    changes: Fields,
    status: 'draft' | 'published',
    original?: Fields,
  ) {
    const saved = await this.request(uid ? 'post/' + uid + '/' : 'post/', changes);
    try {
      if (uid && saved.uid !== uid) throw new Error();
      const row = await this.get(uid ?? saved.uid);
      if (row.is_page !== false || row.status !== status) throw new Error();
      if (original) {
        // An approved edit must also leave the permalink, date and every
        // other unapproved field intact. Never issue a corrective write.
        for (const k of [...postFields, 'content']) {
          if (
            k !== 'last_modified' &&
            !Object.hasOwn(changes, k) &&
            JSON.stringify(row[k]) !== JSON.stringify(original[k])
          )
            throw new Error();
        }
      }
      for (const [k, v] of Object.entries(changes)) {
        if (k === 'slug') continue; // Bear canonicalizes slugs and may add a suffix.
        if (
          k === 'published_date' &&
          typeof row[k] === 'string' &&
          typeof v === 'string' &&
          Date.parse(row[k]) === Date.parse(v)
        )
          continue;
        if (JSON.stringify(row[k]) !== JSON.stringify(v)) throw new Error();
      }
      return { verified: true, ...row };
    } catch {
      throw new PublicError(
        'Bear accepted the write, but the saved fields or status could not be verified. Check Bear before doing anything else. Do not repeat the write.',
      );
    }
  }

  async create(changes: Fields) {
    return this.save(null, { ...changes, publish: false, is_page: false }, 'draft');
  }
  async edit(uid: unknown, modified: unknown, changes: Fields) {
    const live = await this.checkedDraft(uid, modified);
    return this.save(requireUid(live.uid), editFields(live, changes, 'draft'), 'draft');
  }
  async editPublished(
    context: ReviewContext,
    uid: unknown,
    modified: unknown,
    input: Fields,
    approval?: Approval,
  ) {
    if (this.policy.mode !== 'publish' || context.subdomain !== this.subdomain)
      throw new PublicError('This preview requires publish mode and the same blog.');
    const live = await this.get(uid);
    if (
      live.is_page !== false ||
      live.status !== 'published' ||
      typeof live.published_date !== 'string' ||
      !Number.isFinite(Date.parse(live.published_date)) ||
      typeof live.slug !== 'string' ||
      !live.slug ||
      typeof live.url !== 'string' ||
      !live.url ||
      !String(live.title).trim()
    ) {
      throw new PublicError(
        'Only a published post with a verified date and permalink can be edited. Drafts, scheduled posts and pages are excluded.',
      );
    }
    if (typeof modified !== 'string' || !modified || live.last_modified !== modified) {
      throw new PublicError(
        'The live post changed. Read it again, preview the new changes and ask for fresh approval.',
      );
    }
    const changes = editFields(live, input, 'published');
    if (!approval) return previewEdit(context, live, changes);
    await verifyApproval(context, live, changes, approval);
    return this.save(requireUid(live.uid), changes, 'published', live);
  }
  async publish(uid: unknown, modified: unknown, title: unknown, confirmed: unknown) {
    if (this.policy.mode !== 'publish') throw new PublicError('Publishing is disabled.');
    if (confirmed !== true)
      throw new PublicError('Publishing requires an explicit request from the user.');
    const live = await this.checkedDraft(uid, modified);
    if (title !== live.title || !String(live.content).trim())
      throw new PublicError('Read the draft again and confirm its exact title and content.');
    if (
      live.published_date &&
      (!Number.isFinite(Date.parse(String(live.published_date))) ||
        Date.parse(String(live.published_date)) > Date.now())
    ) {
      throw new PublicError(
        'This draft has a future or invalid date. No post has been scheduled or published.',
      );
    }
    return this.save(requireUid(live.uid), { publish: true }, 'published');
  }
}
