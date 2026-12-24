import { PublicError } from './config.ts';
import type { Fields } from './bear.ts';

export type ReviewContext = { key: CryptoKey; subdomain: string; user: string };
export type Approval = {
  confirm_title: unknown;
  preview_id: unknown;
  user_approved_changes: unknown;
};
const encoder = new TextEncoder();
const lifetime = 30 * 60 * 1000;
const reviewAgain =
  'This preview is invalid, expired or no longer matches. Read the post again, show a new preview and ask for fresh approval.';

// A receipt authenticates a preview, not consent. The MCP client checks
// the user's reply. Restarting this single-owner server invalidates old previews.
export async function newReviewContext(subdomain: string, user: string): Promise<ReviewContext> {
  const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
  return { key, subdomain, user };
}

function payload(context: ReviewContext, expires: number, live: Fields, changes: Fields) {
  // Bear.get constructs live in allowlist order. Tool argument order can vary.
  const entries = Object.keys(changes)
    .sort()
    .map((k) => [k, changes[k]]);
  return encoder.encode(JSON.stringify([context.subdomain, context.user, expires, live, entries]));
}

// Omit only identical lines at the edges, keeping one line of context on
// either side. This also makes blank-line insertions and removals visible.
function markdownChange(before: string, after: string) {
  const left = before.split('\n'),
    right = after.split('\n');
  const limit = Math.min(left.length, right.length);
  let start = 0,
    end = 0;
  while (start < limit && left[start] === right[start]) start++;
  while (end < limit - start && left[left.length - end - 1] === right[right.length - end - 1])
    end++;
  start = Math.max(0, start - 1);
  end = Math.max(0, end - 1);
  const excerpt = (lines: string[]) => lines.slice(start, lines.length - end).join('\n');
  return { start_line: start + 1, before: excerpt(left), after: excerpt(right) };
}

export async function previewEdit(context: ReviewContext, live: Fields, changes: Fields) {
  const expires = Date.now() + lifetime;
  const sig = await crypto.subtle.sign(
    'HMAC',
    context.key,
    payload(context, expires, live, changes),
  );
  const hex = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
  const diff: Fields = {};
  for (const [k, after] of Object.entries(changes)) {
    diff[k] =
      k === 'content'
        ? markdownChange(String(live.content), String(after))
        : { before: live[k] ?? null, after };
  }
  return {
    status: 'awaiting_approval',
    uid: live.uid,
    confirm_title: live.title,
    url: live.url,
    expected_last_modified: live.last_modified,
    changes: diff,
    preview_id: expires + '.' + hex,
    expires_at: new Date(expires).toISOString(),
    next_step:
      'Show the title, URL and every exact before/after change in chat. Ask whether to apply these changes to the live post and wait for an explicit reply. No changes have been saved.',
  };
}

export async function verifyApproval(
  context: ReviewContext,
  live: Fields,
  changes: Fields,
  approval: Approval,
) {
  if (approval.user_approved_changes !== true || approval.confirm_title !== live.title) {
    throw new PublicError(
      'Applying live changes requires the original title and explicit approval of this preview.',
    );
  }
  const match =
    typeof approval.preview_id === 'string' &&
    /^(\d{13})\.([a-f0-9]{64})$/.exec(approval.preview_id);
  if (!match || Number(match[1]) <= Date.now()) throw new PublicError(reviewAgain);
  const signature = Uint8Array.from(match[2].match(/../g)!, (pair) => parseInt(pair, 16));
  const valid = await crypto.subtle.verify(
    'HMAC',
    context.key,
    signature,
    payload(context, Number(match[1]), live, changes),
  );
  if (!valid) throw new PublicError(reviewAgain);
}
