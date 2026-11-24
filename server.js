const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { createProxyMiddleware, responseInterceptor } = require('http-proxy-middleware');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const BASE_UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(BASE_UPLOADS_DIR)) {
  fs.mkdirSync(BASE_UPLOADS_DIR, { recursive: true });
}

function sanitizeName(name) {
  return (name || 'Неизвестный студент')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTimeString() {
  const d = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

function writeViolationLog(folderName, type, message) {
  const safeFolder = sanitizeName(folderName);
  const targetDir = path.join(BASE_UPLOADS_DIR, safeFolder);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  const timestamp = new Date().toLocaleTimeString();
  const logLine = `[${timestamp}] [${type}] ${message}\n`;
  console.log(`[НАРУШЕНИЕ (${safeFolder})]: ${logLine.trim()}`);
  fs.appendFileSync(path.join(targetDir, 'violations.log'), logLine, 'utf8');
}

app.use(cors({ origin: true, credentials: true }));

// ==========================================
// 1. ТОЛЬКО НАШИ ФАЙЛЫ И API ПРОКТОРИНГА
// ==========================================
app.get('/', (req, res, next) => {
  if (req.headers['sec-fetch-dest'] === 'iframe') {
    return next(); // запрос пришёл изнутри iframe — передаём дальше в прокси iSpring
  }
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/style.css', (req, res) => res.sendFile(path.join(__dirname, 'public', 'style.css')));
app.get('/proctor.js', (req, res) => res.sendFile(path.join(__dirname, 'public', 'proctor.js')));

const proctorRouter = express.Router();
proctorRouter.use(express.json({ limit: '50mb' }));

proctorRouter.post('/upload-snapshot', (req, res) => {
  const { imageBase64, folderName, isViolation, violationType } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'Изображение отсутствует' });

  const safeFolder = sanitizeName(folderName || 'Общие');
  const targetDir = path.join(BASE_UPLOADS_DIR, safeFolder);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  const timeStr = getTimeString();
  const filename = isViolation
    ? `нарушение [${sanitizeName(violationType || 'Неизвестно')}] [${timeStr}].jpg`
    : `фото студента [${timeStr}].jpg`;

  const filePath = path.join(targetDir, filename);
  const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');

  fs.writeFile(filePath, base64Data, 'base64', (err) => {
    if (err) {
      console.error('Ошибка записи файла:', err);
      return res.status(500).json({ error: 'Ошибка сохранения' });
    }
    console.log(`[ФОТО СОХРАНЕНО (${safeFolder})]: ${filename}`);
    res.json({ status: 'ok', file: filename });
  });
});

proctorRouter.post('/log', (req, res) => {
  const { folderName, type, message } = req.body;
  if (folderName && type && message) {
    writeViolationLog(folderName, type, message);
    return res.json({ status: 'ok' });
  }
  res.status(400).json({ error: 'Неверные данные' });
});

app.use('/proctor-api', proctorRouter);

// ==========================================
// 2. ВСЁ ОСТАЛЬНОЕ — НАПРЯМУЮ В ISPRING
// ==========================================
const ISPRING_BASE_DOMAIN = 'https://leskadr.ispringonline.ru';

const ispringProxy = createProxyMiddleware({
  target: ISPRING_BASE_DOMAIN,
  changeOrigin: true,
  secure: true,
  ws: true,
  selfHandleResponse: true, // нужно для переписывания ссылок в теле ответа
  proxyTimeout: 30000,
  timeout: 30000,
  cookieDomainRewrite: { '*': '' },
  on: {
    proxyReq: (proxyReq, req) => {
      proxyReq.setHeader('Host', 'leskadr.ispringonline.ru');
      proxyReq.setHeader('Referer', `${ISPRING_BASE_DOMAIN}/`);
      proxyReq.removeHeader('sec-fetch-dest');
      proxyReq.removeHeader('sec-fetch-mode');
      proxyReq.removeHeader('sec-fetch-site');

      if (req.url.includes('/proxy/') || req.url.includes('standalone_quiz')) {
        console.log('[PROXY QUIZ REQ]:', req.method, req.url);
        console.log('  Cookie:', req.headers.cookie ? 'ЕСТЬ' : 'НЕТ');
      }
    },
proxyRes: responseInterceptor(async (responseBuffer, proxyRes, req, res) => {
      if (proxyRes.headers['location']) {
        const cleanLocation = proxyRes.headers['location']
          .replace('https://leskadr.ispringonline.ru', '')
          .replace('http://leskadr.ispringonline.ru', '');
        proxyRes.headers['location'] = cleanLocation;
        res.setHeader('Location', cleanLocation);
      }

      delete proxyRes.headers['x-frame-options'];
      delete proxyRes.headers['content-security-policy'];
      delete proxyRes.headers['content-security-policy-report-only'];
      delete proxyRes.headers['frame-options'];

      res.removeHeader('X-Frame-Options');
      res.removeHeader('Content-Security-Policy');
      res.removeHeader('Content-Security-Policy-Report-Only');

      const code = proxyRes.statusCode;
      if (code === 301 || code === 302 || code === 307 || code === 308) {
        return responseBuffer;
      }

      const contentType = proxyRes.headers['content-type'] || '';
      const isText = /text\/|javascript|json|xml|svg/i.test(contentType);
      if (!isText) {
        return responseBuffer;
      }

      res.removeHeader('Content-Encoding');
      delete proxyRes.headers['content-encoding'];

      const host = req.get('host');
      const hostOrigin = req.protocol + '://' + host;

      let text = responseBuffer.toString('utf8');
      text = text.split('https://leskadr.ispringonline.ru').join(hostOrigin);
      text = text.split('http://leskadr.ispringonline.ru').join(hostOrigin);
      text = text.split('https:\\/\\/leskadr.ispringonline.ru').join(hostOrigin.replace(/\//g, '\\/'));
      text = text.split('http:\\/\\/leskadr.ispringonline.ru').join(hostOrigin.replace(/\//g, '\\/'));
      text = text.split('//leskadr.ispringonline.ru').join('//' + host);
      text = text.split('leskadr.ispringonline.ru').join(host);

      return text;
    }),



    error: (err, req, res) => {
      console.error('[ОШИБКА ПРОКСИ]:', err.message);
      if (res && typeof res.status === 'function' && !res.headersSent) {
        res.status(502).send('Ошибка соединения с iSpring. Обновите страницу.');
      } else if (res && typeof res.end === 'function') {
        res.end();
      }
    }
  }
});




app.use('/', ispringProxy);

// ==========================================
// 3. WEBSOCKET ДЛЯ ЛОГОВ
// ==========================================
wss.on('connection', (ws) => {
  let sessionFolder = 'Общие';

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      if (data.type === 'INIT_SESSION') {
        sessionFolder = sanitizeName(data.folderName);
        const targetDir = path.join(BASE_UPLOADS_DIR, sessionFolder);
        if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
        console.log(`[СЕССИЯ ОТКРЫТА]: ${sessionFolder}`);
        return;
      }
      writeViolationLog(sessionFolder, data.type, data.message);
    } catch (err) {
      console.error('WS Error:', err);
    }
  });
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
  console.log(`Прокси iSpring: ${ISPRING_BASE_DOMAIN}`);
});