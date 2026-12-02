import { route, readInput } from '../lib/http.js';
import { loadImage, describe } from '../lib/image.js';

export default route(['GET', 'POST'], async (req, res, started) => {
  const input = readInput(req);
  const { buffer, meta } = await loadImage(input);

  res.setHeader('X-Processing-Ms', Date.now() - started);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ metadata: describe(buffer, meta) });
});