import { route, readInput } from '../lib/http.js';
import { loadImage, describe, parseThumbOptions, makeThumbnail } from '../lib/image.js';

export default route(['GET', 'POST'], async (req, res, started) => {
  const input = readInput(req);
  const opts = parseThumbOptions(input);          // validate params before downloading anything
  const { buffer, meta } = await loadImage(input);
  const original = describe(buffer, meta);
  const thumb = await makeThumbnail(buffer, opts, meta);

  res.setHeader('X-Original-Width', original.width);
  res.setHeader('X-Original-Height', original.height);
  res.setHeader('X-Original-Bytes', original.sizeBytes);
  res.setHeader('X-Original-Format', original.format);
  res.setHeader('X-Processing-Ms', Date.now() - started);

  if (opts.output === 'datauri') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      original,
      thumbnail: {
        format: thumb.format,
        mimeType: thumb.mimeType,
        width: thumb.info.width,
        height: thumb.info.height,
        sizeBytes: thumb.data.length,
        dataUri: `data:${thumb.mimeType};base64,${thumb.data.toString('base64')}`,
      },
    });
  }

  // GET by URL is safe to cache on Vercel's CDN, so repeat requests never hit the function.
  res.setHeader(
    'Cache-Control',
    req.method === 'GET' ? 'public, max-age=86400, s-maxage=86400' : 'no-store'
  );
  res.setHeader('Content-Type', thumb.mimeType);
  res.setHeader('Content-Length', thumb.data.length);
  return res.status(200).send(thumb.data);
});