import { route } from '../lib/http.js';
import '../lib/image.js'; // loads sharp too, so its cold-start time is realistic

export default route(['GET'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ status: 'ok', time: new Date().toISOString() });
});