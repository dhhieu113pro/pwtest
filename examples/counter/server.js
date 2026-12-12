'use strict';

const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const html = readFileSync(path.join(__dirname, 'index.html'));

function createDemoServer() {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    if (req.method === 'GET' && req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ready":true}');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
  });
}

if (require.main === module) {
  const port = Number(process.argv[2] || 4174);
  createDemoServer().listen(port, '127.0.0.1', () => console.log('Demo listening on http://127.0.0.1:' + port));
}

module.exports = { createDemoServer };
