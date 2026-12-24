export const coreVersion = '0.2.0';

export type Policy = {
  mode: 'read' | 'drafts' | 'publish';
  uploads: boolean;
  attachmentOnly?: boolean;
};

export type Blog = Policy & {
  subdomain: string;
  apiKey: string;
  userAgent?: string;
};

export class PublicError extends Error {}

// Credentials, permissions and the destination come only from the trusted host.
export function validateBlog(blog: Blog): Blog {
  const subdomain = blog.subdomain.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain))
    throw new PublicError('BEAR_BLOG_SUBDOMAIN must be a single Bear subdomain label.');
  if (typeof blog.apiKey !== 'string' || !/^[!-~]{1,1024}$/.test(blog.apiKey))
    throw new PublicError('Invalid BEAR_BLOG_API_KEY format.');
  if (blog.mode !== 'read' && blog.mode !== 'drafts' && blog.mode !== 'publish')
    throw new PublicError('BEAR_BLOG_MODE must be read, drafts or publish.');
  if (typeof blog.uploads !== 'boolean' || (blog.mode === 'read' && blog.uploads))
    throw new PublicError('Uploads require drafts or publish mode.');
  return { ...blog, subdomain };
}

// Share one guard per owner in a process or isolate. Never queue a stale write.
export function createWriteGuard() {
  let writing = false;
  return async function withWriteGuard<T>(operation: () => Promise<T>) {
    if (writing)
      throw new PublicError('Another change is in progress. Read the item again when it finishes.');
    writing = true;
    try {
      return await operation();
    } finally {
      writing = false;
    }
  };
}
