export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

// Module scope runs once per container, so this is true only on a cold start.
let coldStart = true;

export function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'X-Original-Width, X-Original-Height, X-Original-Bytes, X-Original-Format, X-Cold-Start, X-Processing-Ms'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
  if (ALLOWED_ORIGIN !== '*') res.setHeader('Vary', 'Origin');
}

export function sendError(res, status, code, message) {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ error: { status, code, message } });
}

// Wraps every endpoint: CORS on every response, preflight, method check, error mapping.
export function route(methods, handler) {
  return async (req, res) => {
    const started = Date.now();
    setCors(res);
    res.setHeader('X-Cold-Start', String(coldStart));
    coldStart = false;

    if (req.method === 'OPTIONS') return res.status(204).end();

    if (!methods.includes(req.method)) {
      res.setHeader('Allow', [...methods, 'OPTIONS'].join(', '));
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', `Use ${methods.join(' or ')}.`);
    }

    try {
      await handler(req, res, started);
    } catch (err) {
      if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
      console.error(err);
      return sendError(res, 500, 'INTERNAL_ERROR', 'Something went wrong while processing the image.');
    }
  };
}

// GET reads ?query params, POST reads a JSON body.
export function readInput(req) {
  if (req.method === 'GET') return { ...req.query };

  let body;
  try {
    body = req.body; // Vercel parses JSON lazily and throws here on malformed JSON
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'INVALID_BODY', 'Send a JSON body (Content-Type: application/json) with "url" or "image".');
  }
  return body;
}