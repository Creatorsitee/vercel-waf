import express from 'express';
import handler from './api/index.js';

const app = express();
const PORT = 3000;
const HOST = '0.0.0.0';

app.get('/', (req, res) => {
  if (req.query?.url) {
    return handler(req, res);
  }
  res.status(200).json({
    ok: true,
    service: 'vercel-challenge-solver',
    usage: 'GET /api/index?url=https://example.com  or  POST /api/index { "url": "..." }',
    options: {
      raw: 'Append &raw=1 or { "raw": true } to return raw HTML',
      nocache: 'Append &nocache=1 or { "nocache": true } to bypass cache',
    },
  });
});

app.post('/', (req, res) => handler(req, res));
app.options('/', (req, res) => handler(req, res));
app.all(['/api', '/api/index'], (req, res) => handler(req, res));

app.listen(PORT, HOST, () => {
  console.log(`Server running at http://${HOST}:${PORT}`);
});
