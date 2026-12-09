// Solo para el instalador de Windows 7 (Electron 22, Node 16): agrega lo que la app usa de versiones nuevas.
const { protocol, net } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

if (!globalThis.fetch) {
  const { fetch, Request, Response, Headers, FormData } = require('undici');
  Object.assign(globalThis, { fetch, Request, Response, Headers, FormData });
}

const TIPOS = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.map': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject'
};

if (!net.fetch) {
  // main.js solo lo usa para archivos locales (file://)
  net.fetch = async (url) => {
    const archivo = fileURLToPath(url);
    const tipo = TIPOS[path.extname(archivo).toLowerCase()] || 'application/octet-stream';
    return new Response(fs.readFileSync(archivo), { headers: { 'content-type': tipo } });
  };
}

if (!protocol.handle) {
  protocol.handle = (esquema, manejador) => {
    protocol.registerBufferProtocol(esquema, (req, responder) => {
      // shortcut: partes blobUUID (archivos adjuntos) se ignoran; la app no guarda archivos subidos
      const partes = (req.uploadData || []).map((d) => d.bytes || (d.file ? fs.readFileSync(d.file) : Buffer.alloc(0)));
      const conCuerpo = !['GET', 'HEAD'].includes(req.method);
      Promise.resolve()
        .then(() => manejador(new Request(req.url, { method: req.method, headers: req.headers, body: conCuerpo ? Buffer.concat(partes) : undefined })))
        .then(async (res) => {
          const headers = {};
          res.headers.forEach((v, k) => { headers[k] = v; });
          const tipo = (headers['content-type'] || 'text/html').split(';')[0];
          responder({ statusCode: res.status, mimeType: tipo, charset: 'utf-8', headers, data: Buffer.from(await res.arrayBuffer()) });
        })
        .catch((e) => responder({ statusCode: 500, mimeType: 'text/plain', data: Buffer.from('Error: ' + e.message) }));
    });
  };
}
