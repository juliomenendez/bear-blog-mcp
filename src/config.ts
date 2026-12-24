export type Blog = {
  subdomain: string;
  apiKey: string;
  mode: 'read' | 'drafts' | 'publish';
  uploads: boolean;
};

export class PublicError extends Error {}

export function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new PublicError('Set ' + name + ' in the server environment.');
  return value;
}

// Keep credentials and the destination out of model-controlled arguments.
export function blogConfig(env: NodeJS.ProcessEnv): Blog {
  const subdomain = required(env, 'BEAR_BLOG_SUBDOMAIN').toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain))
    throw new PublicError('BEAR_BLOG_SUBDOMAIN must be a single Bear subdomain label.');
  const apiKey = required(env, 'BEAR_BLOG_API_KEY');
  if (!/^[!-~]{1,1024}$/.test(apiKey)) throw new PublicError('Invalid BEAR_BLOG_API_KEY format.');
  const mode = env.BEAR_BLOG_MODE ?? 'read';
  if (mode !== 'read' && mode !== 'drafts' && mode !== 'publish')
    throw new PublicError('BEAR_BLOG_MODE must be read, drafts or publish.');
  const uploads = env.BEAR_BLOG_UPLOADS ?? 'false';
  if (uploads !== 'true' && uploads !== 'false')
    throw new PublicError('BEAR_BLOG_UPLOADS must be true or false.');
  if (mode === 'read' && uploads === 'true')
    throw new PublicError('Uploads require drafts or publish mode.');
  return { subdomain, apiKey, mode, uploads: uploads === 'true' };
}
