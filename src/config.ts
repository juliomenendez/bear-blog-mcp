import { PublicError, validateBlog, type Blog } from '../packages/core/src/index.ts';

export function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new PublicError('Set ' + name + ' in the server environment.');
  return value;
}

export function blogConfig(env: NodeJS.ProcessEnv): Blog {
  const mode = env.BEAR_BLOG_MODE ?? 'read';
  if (mode !== 'read' && mode !== 'drafts' && mode !== 'publish')
    throw new PublicError('BEAR_BLOG_MODE must be read, drafts or publish.');
  const uploads = env.BEAR_BLOG_UPLOADS ?? 'false';
  if (uploads !== 'true' && uploads !== 'false')
    throw new PublicError('BEAR_BLOG_UPLOADS must be true or false.');
  return validateBlog({
    subdomain: required(env, 'BEAR_BLOG_SUBDOMAIN'),
    apiKey: required(env, 'BEAR_BLOG_API_KEY'),
    mode,
    uploads: uploads === 'true',
  });
}
