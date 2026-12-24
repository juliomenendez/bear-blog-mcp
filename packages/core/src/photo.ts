import { PublicError } from './config.ts';

export const sizeLimit = 10_000_000;
const tooLarge = 'Use a JPEG, PNG, or WebP photo no larger than 10 MB.';
const invalidPhoto =
  'Choose a complete JPEG, PNG, or WebP image. For an iPhone HEIC file, export a JPEG first.';
const missingFile = 'Use a supported photo attached to this chat.';

function allowedFileURL(value: string) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new PublicError(missingFile);
  }
  const host = url.hostname;
  // No general URL import, cookies, Bear headers, or unverified redirect destinations.
  const supported =
    /^([a-z0-9-]+\.)+oaiusercontent\.com$/.test(host) ||
    /^(?:oaisdmntpr|oaisdsorpr)[a-z0-9-]*\.blob\.core\.windows\.net$/.test(host) ||
    /^(?:oaisdmntpr|oaisdsorpr)[a-z0-9-]*aws\.s3\.[a-z0-9-]+\.amazonaws\.com$/.test(host) ||
    (host === 'chatgpt.com' && /^\/backend-api\/(?:files\/|estuary\/content$)/.test(url.pathname));
  if (
    !supported ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    url.href.length > 16384
  )
    throw new PublicError(missingFile);
  return url;
}

export async function readPhotoBytes(source: Request | Response) {
  if (Number(source.headers.get('Content-Length')) > sizeLimit) throw new PublicError(tooLarge);
  if (!source.body) throw new PublicError(invalidPhoto);
  const read = source.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await read.read();
      if (done) break;
      length += value.byteLength;
      if (length > sizeLimit) {
        await read.cancel().catch(() => {});
        throw new PublicError(tooLarge);
      }
      parts.push(value);
    }
  } finally {
    read.releaseLock();
  }
  if (!length) throw new PublicError(invalidPhoto);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export async function getAttachment(input: unknown, base64?: unknown) {
  if (base64 !== undefined) {
    if (
      input !== undefined ||
      typeof base64 !== 'string' ||
      base64.length > 4 * Math.ceil(sizeLimit / 3)
    )
      throw new PublicError('Provide one file reference or one base64 image up to 10 MB.');
    let raw: string;
    try {
      raw = atob(base64);
    } catch {
      throw new PublicError('Use standard base64 without a data URL prefix or whitespace.');
    }
    if (!raw.length || raw.length > sizeLimit || btoa(raw) !== base64)
      throw new PublicError('Use standard base64 without a data URL prefix or whitespace.');
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
    return data;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new PublicError(missingFile);
  const file = input as Record<string, unknown>;
  if (
    Object.entries(file).some(
      ([k, v]) =>
        !['download_url', 'file_id', 'file_name', 'mime_type'].includes(k) || typeof v !== 'string',
    ) ||
    typeof file.file_id !== 'string' ||
    !file.file_id.trim() ||
    file.file_id.length > 512 ||
    typeof file.download_url !== 'string'
  )
    throw new PublicError(missingFile);
  let url = allowedFileURL(file.download_url);
  const signal = AbortSignal.timeout(15000);
  try {
    for (let redirects = 0; redirects <= 2; redirects++) {
      const res = await fetch(url.href, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'manual',
        signal,
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const dest = res.headers.get('Location');
        await res.body?.cancel();
        if (!dest) break;
        url = allowedFileURL(new URL(dest, url).href);
        continue;
      }
      if (res.status !== 200) break;
      return await readPhotoBytes(res);
    }
  } catch (error) {
    if (error instanceof PublicError) throw error;
  }
  throw new PublicError(
    'The ChatGPT attachment could not be read. No upload was attempted. ' + missingFile,
  );
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new PublicError(invalidPhoto);
}

function label(bytes: Uint8Array, start: number, n = 4) {
  return String.fromCharCode(...bytes.subarray(start, start + n));
}

// Retain orientation only. Never carry an entire camera EXIF directory, thumbnail,
// GPS record or IPTC caption into the hosted file.
function orientation(data: Uint8Array) {
  const prefix = label(data, 0, 6) === 'Exif\0\0' ? 6 : 0;
  if (data.length < prefix + 8) return 1;
  const info = new DataView(data.buffer, data.byteOffset + prefix, data.byteLength - prefix);
  const little = info.getUint16(0) === 0x4949;
  if ((!little && info.getUint16(0) !== 0x4d4d) || info.getUint16(2, little) !== 42) return 1;
  const pos = info.getUint32(4, little);
  if (pos + 2 > info.byteLength) return 1;
  const n = info.getUint16(pos, little);
  for (let i = 0; i < n && pos + 2 + 12 * (i + 1) <= info.byteLength; i++) {
    const k = pos + 2 + i * 12;
    if (
      info.getUint16(k, little) === 0x112 &&
      info.getUint16(k + 2, little) === 3 &&
      info.getUint32(k + 4, little) === 1
    ) {
      const value = info.getUint16(k + 8, little);
      if (value >= 1 && value <= 8) return value;
    }
  }
  return 1;
}

function directionTag(turn: number) {
  // Big-endian TIFF with a single SHORT orientation field.
  return new Uint8Array([
    77,
    77,
    0,
    42,
    0,
    0,
    0,
    8,
    0,
    1,
    1,
    18,
    0,
    3,
    0,
    0,
    0,
    1,
    0,
    turn,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
}

function pngDirection(turn: number) {
  const tag = directionTag(turn);
  const chunk = new Uint8Array(12 + tag.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, tag.length);
  chunk.set([101, 88, 73, 102], 4); // eXIf
  chunk.set(tag, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  view.setUint32(chunk.length - 4, ~crc >>> 0);
  return chunk;
}

function jpeg(data: Uint8Array, view: DataView) {
  const parts: Uint8Array[] = [data.subarray(0, 2)];
  let at = 2,
    haveFrame = false,
    haveScan = false,
    turn = 1;
  while (at < data.length) {
    const start = at;
    check(data[at++] === 255);
    while (data[at] === 255) at++;
    const code = data[at++];
    if (code === 0xd9) {
      check(haveFrame && haveScan);
      parts.push(data.subarray(start, at));
      return parts;
    }
    check(at + 2 <= data.length && code > 0 && code !== 0xd8);
    const len = view.getUint16(at);
    const end = at + len;
    check(len >= 2 && end <= data.length);
    if ([0xc0, 0xc1, 0xc2].includes(code)) {
      check(len >= 11 && view.getUint16(at + 3) && view.getUint16(at + 5));
      haveFrame = true;
    }
    if (code === 0xe1 && turn === 1) {
      if (label(data, at + 2, 6) === 'Exif\0\0') turn = orientation(data.subarray(at + 2, end));
      if (turn !== 1)
        parts.push(
          new Uint8Array([255, 225, 0, 34, 69, 120, 105, 102, 0, 0, ...directionTag(turn)]),
        );
    }
    if (code === 0xda) {
      check(haveFrame && len >= 8);
      haveScan = true;
      let stop = end;
      while (stop < data.length - 1) {
        if (data[stop] !== 255) {
          stop++;
          continue;
        }
        if (data[stop + 1] === 0 || (data[stop + 1] >= 0xd0 && data[stop + 1] <= 0xd7)) {
          stop += 2;
          continue;
        }
        break;
      }
      parts.push(data.subarray(start, stop));
      at = stop;
      continue;
    }
    const profile = code === 0xe2 && label(data, at + 2, 12) === 'ICC_PROFILE\0';
    if ((code < 0xe0 || code > 0xef || profile || code === 0xee) && code !== 0xfe)
      parts.push(data.subarray(start, end));
    at = end;
  }
  throw new PublicError(invalidPhoto);
}

function png(data: Uint8Array, view: DataView) {
  const parts = [data.subarray(0, 8)];
  let pixels = false,
    turn = 1;
  for (let at = 8; at + 12 <= data.length; ) {
    const length = view.getUint32(at);
    const type = label(data, at + 4),
      end = at + length + 12;
    check(end <= data.length);
    if (at === 8)
      check(type === 'IHDR' && length === 13 && view.getUint32(at + 8) && view.getUint32(at + 12));
    if (type === 'IDAT' && length) pixels = true;
    if (type === 'eXIf') turn = orientation(data.subarray(at + 8, end - 4));
    if (
      [
        'IHDR',
        'PLTE',
        'IDAT',
        'IEND',
        'tRNS',
        'gAMA',
        'cHRM',
        'sRGB',
        'iCCP',
        'sBIT',
        'acTL',
        'fcTL',
        'fdAT',
      ].includes(type)
    )
      parts.push(data.subarray(at, end));
    if (type === 'IEND') {
      check(pixels && length === 0);
      if (turn !== 1) parts.splice(2, 0, pngDirection(turn));
      return parts;
    }
    at = end;
  }
  throw new PublicError(invalidPhoto);
}

function webp(data: Uint8Array, view: DataView) {
  const header = Uint8Array.from(data.subarray(0, 12));
  const parts = [header];
  check(view.getUint32(4, true) + 8 === data.length);
  let at = 12,
    size = 12,
    pixels = false,
    turn = 1;
  let extended: Uint8Array | undefined;
  while (at + 8 <= data.length) {
    const name = label(data, at);
    const len = view.getUint32(at + 4, true);
    const end = at + 8 + len + (len % 2);
    check(end <= data.length);
    if (name === 'EXIF') turn = orientation(data.subarray(at + 8, at + 8 + len));
    if (['VP8 ', 'VP8L', 'ANMF'].includes(name) && len >= 5) pixels = true;
    if (['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ICCP', 'ANIM', 'ANMF'].includes(name)) {
      const chunk = data.slice(at, end);
      if (name === 'VP8X') {
        check(len === 10);
        chunk[8] &= ~0x0c;
        extended = chunk;
      }
      parts.push(chunk);
      size += chunk.length;
    }
    at = end;
  }
  check(pixels && at === data.length);
  if (extended && turn !== 1) {
    const tag = directionTag(turn);
    extended[8] |= 0x08;
    const chunk = new Uint8Array([69, 88, 73, 70, tag.length, 0, 0, 0, ...tag]);
    parts.push(chunk);
    size += chunk.length;
  }
  new DataView(header.buffer).setUint32(4, size - 8, true);
  return parts;
}

// Do not reuse a camera filename, storage path, or temporary attachment ID.
export function preparePhoto(data: Uint8Array, requestedName?: unknown) {
  if (data.length > sizeLimit) throw new PublicError(tooLarge);
  check(data.length >= 12);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let type: string, ext: string, parts: Uint8Array[];
  if (view.getUint16(0) === 0xffd8) {
    type = 'image/jpeg';
    ext = 'jpg';
    parts = jpeg(data, view);
  } else if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    type = 'image/png';
    ext = 'png';
    parts = png(data, view);
  } else if (label(data, 0) === 'RIFF' && label(data, 8) === 'WEBP') {
    type = 'image/webp';
    ext = 'webp';
    parts = webp(data, view);
  } else throw new PublicError(invalidPhoto);
  const name =
    typeof requestedName === 'string'
      ? requestedName
          .replace(/\.(?:jpe?g|png|webp)$/i, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 80)
          .replace(/^-+|-+$/g, '')
      : '';
  const stem = name || 'photo-' + crypto.randomUUID().slice(0, 12);
  const cleaned = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  if (cleaned.length > sizeLimit) throw new PublicError(tooLarge);
  let idx = 0;
  for (const part of parts) {
    cleaned.set(part, idx);
    idx += part.length;
  }
  return new File([cleaned], stem + '.' + ext, { type });
}
