import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = 4873;
const STORAGE_DIR = path.join(".", 'storage');

// 確保儲存目錄存在
fs.mkdirSync(STORAGE_DIR, { recursive: true });

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  // 1. 提供 Tarball 壓縮檔下載: GET /<pkg>/-/<file>.tgz
  if (req.method === 'GET' && pathname.includes('/-/')) {
    const filename = path.basename(pathname);
    const filePath = path.join(STORAGE_DIR, filename);

    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Tarball not found' }));
    }

    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return fs.createReadStream(filePath).pipe(res);
  }

  // 解析套件名稱（支援 @scope/pkg 格式的 Scoped Package）
  const pkgName = pathname.slice(1);
  if (!pkgName) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'Vanilla Node npm registry running' }));
  }

  const safePkgName = pkgName.replace('/', '%2f');
  const metaPath = path.join(STORAGE_DIR, `${safePkgName}.json`);

  // 2. 取得套件中繼資料: GET /<pkg>
  if (req.method === 'GET') {
    if (!fs.existsSync(metaPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not found' }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return fs.createReadStream(metaPath).pipe(res);
  }

  // 3. 發佈套件: PUT /<pkg>
  if (req.method === 'PUT') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const attachments = payload._attachments || {};

        // 將 Base64 編碼的壓縮檔寫入硬碟
        for (const [filename, fileData] of Object.entries(attachments)) {
          const cleanFilename = path.basename(filename);
          const buffer = Buffer.from(fileData.data, 'base64');
          fs.writeFileSync(path.join(STORAGE_DIR, cleanFilename), buffer);
        }

        // 讀取現有中繼資料或建立新結構
        let metadata = fs.existsSync(metaPath)
          ? JSON.parse(fs.readFileSync(metaPath, 'utf8'))
          : { name: pkgName, versions: {}, 'dist-tags': {} };

        // 合併新版本資訊，並將 tarball 下載路徑指向本地伺服器
        for (const [ver, verData] of Object.entries(payload.versions || {})) {
          const tarballName = `${pkgName.split('/').pop()}-${ver}.tgz`;
          verData.dist = verData.dist || {};
          verData.dist.tarball = `http://${req.headers.host}/${pkgName}/-/${tarballName}`;
          metadata.versions[ver] = verData;
        }

        Object.assign(metadata['dist-tags'], payload['dist-tags'] || {});
        fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2));

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 其他未實作的端點（如安全性稽核 audits、登入等）
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not implemented' }));
});

server.listen(PORT, () => {
  console.log(`Vanilla npm registry listening on http://localhost:${PORT}`);
});
