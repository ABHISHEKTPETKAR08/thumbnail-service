// Image loading, validation, metadata and thumbnail generation.
import sharp from 'sharp';
import { HttpError } from './http.js';

// Loaded once per container (cold start); warm invocations reuse it.
sharp.cache(false);     // don't keep decoded images in memory between requests
sharp.concurrency(1);   // serverless gives a small CPU slice; avoid thread contention

const MAX_INPUT_BYTES = 10 * 1024 * 1024;   // 10 MB for URL downloads
const MAX_INPUT_PIXELS = 50_000_000;        // blocks "decompression bomb" images
const FETCH_TIMEOUT_MS = 8000;              // fail fast instead of hitting the platform timeout
const ALLOWED_INPUT = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'tiff']);
const OUTPUT_MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif', gif: 'image/gif' };
const INPUT_MIME = { ...OUTPUT_MIME, tiff: 'image/tiff' };

export async function loadImage(input) {
  const { url, image } = input;
  if (url && image) throw new HttpError(400, 'AMBIGUOUS_INPUT', 'Send either "url" or "image", not both.');
  if (!url && !image) throw new HttpError(400, 'MISSING_INPUT', 'Send an image "url" or a base64 "image".');

  const { buffer, contentType } = url
    ? await fetchImage(url)
    : { buffer: decodeBase64(image), contentType: null };
  const meta = await inspect(buffer, contentType);
  return { buffer, meta };
}

function decodeBase64(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_BASE64', '"image" must be a base64 string.');

  // Accept both raw base64 and data URIs like "data:image/png;base64,iVBOR..."
  let b64 = value.trim();
  if (b64.startsWith('data:')) {
    const comma = b64.indexOf(',');
    if (comma === -1 || !b64.slice(0, comma).endsWith(';base64')) {
      throw new HttpError(400, 'INVALID_BASE64', 'Data URI must be base64-encoded.');
    }
    b64 = b64.slice(comma + 1);
  }
  b64 = b64.replace(/\s/g, '');
  if (!b64 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64)) {
    throw new HttpError(400, 'INVALID_BASE64', '"image" is not valid base64.');
  }

  const buffer = Buffer.from(b64, 'base64');
  if (buffer.length > MAX_INPUT_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Image exceeds 10 MB.');
  return buffer;
}

async function fetchImage(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'INVALID_URL', '"url" is not a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'INVALID_URL', 'Only http and https URLs are allowed.');
  }

  let response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: 'image/*', 'User-Agent': 'thumbnail-service/1.0' },
    });
    if (!response.ok) {
      throw new HttpError(502, 'UPSTREAM_ERROR', `Image URL responded with HTTP ${response.status}.`);
    }

    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_INPUT_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Image exceeds 10 MB.');

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_INPUT_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Image exceeds 10 MB.');

    // The header is only used to explain a failure; the bytes decide what the file is.
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return { buffer, contentType };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new HttpError(504, 'UPSTREAM_TIMEOUT', `Image URL did not respond within ${FETCH_TIMEOUT_MS / 1000}s.`);
    }
    throw new HttpError(502, 'UPSTREAM_UNREACHABLE', 'Could not download the image URL.');
  }
}

// Format detection: sharp reads the file's own bytes (its "magic number"), never the
// file name or headers. Anything it can't decode is not an image, so the request gets a 400.
async function inspect(buffer, contentType) {
  if (buffer.length === 0) throw new HttpError(400, 'NOT_AN_IMAGE', 'Payload is empty.');

  let meta;
  try {
    meta = await sharp(buffer).metadata();
  } catch {
    const message = contentType && !contentType.startsWith('image/')
      ? `The link returned "${contentType}", not an image.`
      : 'This file is not a valid image.';
    throw new HttpError(400, 'NOT_AN_IMAGE', message);
  }
  // AVIF and iPhone HEIC share the HEIF container; the compression tells them apart.
  if (meta.format === 'heif') {
    if (meta.compression === 'av1') meta.format = 'avif';
    else throw new HttpError(400, 'UNSUPPORTED_FORMAT', 'HEIC photos (the iPhone default) are not supported. Export the photo as JPEG and try again.');
  }
  if (!ALLOWED_INPUT.has(meta.format)) {
    throw new HttpError(400, 'UNSUPPORTED_FORMAT', `Format "${meta.format}" is not supported. Use JPEG, PNG, WebP, GIF, AVIF or TIFF.`);
  }
  if (meta.width * meta.height > MAX_INPUT_PIXELS) {
    throw new HttpError(413, 'IMAGE_TOO_LARGE', 'Image dimensions are too large to process.');
  }
  return meta;
}

export function describe(buffer, meta) {
  const width = meta.autoOrient?.width ?? meta.width;
  const height = meta.autoOrient?.height ?? meta.height;
  return {
    format: meta.format,
    mimeType: INPUT_MIME[meta.format],
    width,
    height,
    aspectRatio: Number((width / height).toFixed(4)),
    sizeBytes: buffer.length,
    sizeHuman: humanBytes(buffer.length),
    hasAlpha: Boolean(meta.hasAlpha),
    colorSpace: meta.space,
    channels: meta.channels,
    density: meta.density ?? null,
    orientation: meta.orientation ?? 1,
    pages: meta.pages ?? 1,
  };
}

// Validates and normalises thumbnail options (from query string or JSON body).
export function parseThumbOptions(input) {
  const width = intParam(input.width, 'width', 16, 1024, 200);
  const height = intParam(input.height, 'height', 16, 1024, null);
  const quality = intParam(input.quality, 'quality', 1, 100, 80);
  const rawFormat = String(input.format ?? '').toLowerCase() === 'jpg' ? 'jpeg' : input.format;
  const format = enumParam(rawFormat, 'format', ['auto', ...Object.keys(OUTPUT_MIME)], 'auto');
  const fit = enumParam(input.fit, 'fit', ['cover', 'contain', 'inside'], 'inside');
  const output = enumParam(input.output, 'output', ['binary', 'datauri'], 'binary');
  return { width, height, quality, format, fit, output };
}

// "auto" keeps the original's format. TIFF can't be shown in most browsers, so it becomes PNG or JPEG.
function resolveFormat(requested, meta) {
  if (requested !== 'auto') return requested;
  if (OUTPUT_MIME[meta.format]) return meta.format;
  return meta.hasAlpha ? 'png' : 'jpeg';
}

export async function makeThumbnail(buffer, opts, meta) {
  const format = resolveFormat(opts.format, meta);
  const encoderOptions = {
    jpeg: { quality: opts.quality, mozjpeg: true },
    webp: { quality: opts.quality },
    avif: { quality: opts.quality },
    png: { compressionLevel: 9 },   // lossless; quality would reduce PNGs to 256 colours
    gif: {},
  }[format];

  const { data, info } = await sharp(buffer, { autoOrient: true, limitInputPixels: MAX_INPUT_PIXELS })
    .resize({
      width: opts.width,
      height: opts.height ?? undefined,
      fit: opts.fit,
      withoutEnlargement: true,
      background: { r: 255, g: 255, b: 255, alpha: 0 },
    })
    .toFormat(format, encoderOptions)
    .toBuffer({ resolveWithObject: true });

  return { data, info, format, mimeType: OUTPUT_MIME[format] };
}

function intParam(raw, name, min, max, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, 'INVALID_PARAM', `"${name}" must be a whole number between ${min} and ${max}.`);
  }
  return n;
}

function enumParam(raw, name, allowed, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const v = String(raw).toLowerCase();
  if (!allowed.includes(v)) {
    throw new HttpError(400, 'INVALID_PARAM', `"${name}" must be one of: ${allowed.join(', ')}.`);
  }
  return v;
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}