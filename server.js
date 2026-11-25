const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const { createProxyMiddleware, responseInterceptor } = require('http-proxy-middleware');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const BASE_UPLOADS_DIR = path.join(__dirname, 'uploads');
const UPLOADS_DIR = BASE_UPLOADS_DIR;
if (!fs.existsSync(BASE_UPLOADS_DIR)) {
  fs.mkdirSync(BASE_UPLOADS_DIR, { recursive: true });
}

const ADMIN_LOGIN = 'admin';
const ADMIN_PASS = 'razvitie2026';
const ADMIN_TOKEN = crypto
  .createHmac('sha256', 'razvitie-proctoring-secret-2026')
  .update(`${ADMIN_LOGIN}:${ADMIN_PASS}`)
  .digest('hex');

// Состояние экзаменационного режима (по умолчанию открыт, чтобы могли заходить слушатели)
let examState = {
  isOpen: true,
  currentExamTitle: 'Итоговая аттестация'
};

// Живые сессии подключённых слушателей по WebSocket: ws -> данные сессии
const activeWsSessions = new Map();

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

function parseTrustFromText(text) {
  if (!text) return null;
  const matches = [...String(text).matchAll(/Доверие:\s*(\d+)%/gi)];
  if (!matches.length) return null;
  return Number(matches[matches.length - 1][1]);
}

function parseViolationsFromLog(logText) {
  if (!logText) return { items: [], trustScore: null };
  const items = [];
  let trustScore = parseTrustFromText(logText);
  const lines = String(logText).split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  for (const line of lines) {
    const match = line.match(/^\[([^\]]+)\]\s*\[([^\]]+)\]\s*(.*)$/);
    if (match) {
      const [, time, code, rest] = match;
      if (!['START', 'FINISH', 'INFO', 'INIT_SESSION'].includes(code.toUpperCase())) {
        items.push({ time, code, details: rest });
      }
    } else if (/нарушен|ошибк|error|warn|violat/i.test(line)) {
      items.push({ time: '', code: 'EVENT', details: line });
    }
  }

  return { items, trustScore };
}

function writeViolationLog(folderName, type, message, sessionObj = null) {
  const safeFolder = sanitizeName(folderName);
  const targetDir = path.join(BASE_UPLOADS_DIR, safeFolder);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  const timestamp = new Date().toLocaleTimeString();
  const logLine = `[${timestamp}] [${type}] ${message}\n`;
  console.log(`[НАРУШЕНИЕ (${safeFolder})]: ${logLine.trim()}`);
  fs.appendFileSync(path.join(targetDir, 'violations.log'), logLine, 'utf8');

  if (sessionObj) {
    const upperType = String(type || '').toUpperCase();
    if (!['START', 'FINISH', 'INFO', 'INIT_SESSION'].includes(upperType)) {
      sessionObj.violationsCount += 1;
    }
    const parsedTrust = parseTrustFromText(message);
    if (parsedTrust !== null) {
      sessionObj.trustScore = parsedTrust;
    } else if (!['START', 'FINISH', 'INFO', 'INIT_SESSION'].includes(upperType)) {
      sessionObj.trustScore = Math.max(0, sessionObj.trustScore - 3);
    }
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return Object.fromEntries(
    header
      .split(';')
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => {
        const idx = part.indexOf('=');
        return idx === -1 ? [part, ''] : [part.slice(0, idx), decodeURIComponent(part.slice(idx + 1))];
      })
  );
}

function isAdminAuthenticated(req) {
  const cookies = parseCookies(req);
  return cookies.proctor_admin === ADMIN_TOKEN;
}

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '50mb' }));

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

// Публичный статус экзамена для страницы слушателя
app.get('/api/exam-status', (req, res) => {
  res.json({
    isOpen: examState.isOpen,
    currentExamTitle: examState.currentExamTitle
  });
});

const proctorRouter = express.Router();
proctorRouter.use(express.json({ limit: '50mb' }));

proctorRouter.post('/upload-snapshot', (req, res) => {
  const { imageBase64, folderName, isViolation, violationType } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'Изображение отсутствует' });

  const safeFolder = sanitizeName(folderName || 'Общие');
  const targetDir = path.join(BASE_UPLOADS_DIR, safeFolder);

  if (!examState.isOpen && !fs.existsSync(targetDir)) {
    return res.status(403).json({ error: 'Приём экзамена закрыт экзаменатором' });
  }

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
    const safeFolder = sanitizeName(folderName);
    const targetDir = path.join(BASE_UPLOADS_DIR, safeFolder);
    if (!examState.isOpen && !fs.existsSync(targetDir)) {
      return res.status(403).json({ error: 'Приём экзамена закрыт экзаменатором' });
    }
    writeViolationLog(folderName, type, message);
    return res.json({ status: 'ok' });
  }
  res.status(400).json({ error: 'Неверные данные' });
});

app.use('/proctor-api', proctorRouter);

// ==========================================
// 2. ПАНЕЛЬ ЭКЗАМЕНАТОРА (УМО)
// ==========================================
function adminAuth(req, res, next) {
  if (isAdminAuthenticated(req)) {
    return next();
  }
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Необходим вход в панель экзаменатора' });
  }
  return res.redirect('/admin/login');
}

app.get('/admin/login', (req, res) => {
  if (isAdminAuthenticated(req)) {
    return res.redirect('/admin');
  }
  res.send(`<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>Вход — Панель экзаменатора</title>
  <style>
    * { box-sizing: border-box; font-family: 'Segoe UI', sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1b33; color: #f4f7fb; }
    .box { width: 100%; max-width: 380px; background: #17294a; border: 1px solid #2b487d; border-radius: 8px; padding: 24px; }
    h2 { margin: 0 0 16px; font-size: 18px; color: #fff; }
    label { display: block; margin-bottom: 6px; font-size: 13px; color: #9db8e6; }
    input { width: 100%; margin-bottom: 14px; padding: 10px 12px; border-radius: 6px; border: 1px solid #2b487d; background: #0f1b33; color: #fff; font-size: 14px; outline: none; }
    input:focus { border-color: #1678dc; }
    button { width: 100%; padding: 10px 14px; border: 0; border-radius: 6px; background: #1678dc; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
    button:hover { background: #1e88f5; }
    .err { color: #ff8a95; font-size: 13px; margin-bottom: 12px; }
  </style>
</head>
<body>
  <form class="box" method="POST" action="/admin/login">
    <h2>Вход в панель УМО</h2>
    ${req.query.error ? '<div class="err">Неверный логин или пароль</div>' : ''}
    <label for="login">Логин</label>
    <input id="login" name="login" type="text" required autofocus>
    <label for="password">Пароль</label>
    <input id="password" name="password" type="password" required>
    <button type="submit">Войти</button>
  </form>
</body>
</html>`);
});

app.post('/admin/login', express.urlencoded({ extended: false }), (req, res) => {
  const { login, password } = req.body || {};
  if (login === ADMIN_LOGIN && password === ADMIN_PASS) {
    res.setHeader('Set-Cookie', `proctor_admin=${ADMIN_TOKEN}; Path=/; HttpOnly; SameSite=Lax`);
    return res.redirect('/admin');
  }
  return res.redirect('/admin/login?error=1');
});

app.post('/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'proctor_admin=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax');
  res.json({ status: 'ok' });
});

app.get('/admin', adminAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/admin/file', adminAuth, (req, res) => {
  try {
    const folder = req.query.folder ? decodeURIComponent(String(req.query.folder)) : '';
    const fileRel = req.query.file ? decodeURIComponent(String(req.query.file)) : '';

    if (!folder || !fileRel) {
      return res.status(400).send('Не указан путь к файлу');
    }

    const baseResolved = path.resolve(UPLOADS_DIR);
    const targetPath = path.resolve(UPLOADS_DIR, folder, fileRel);

    if (!targetPath.startsWith(baseResolved + path.sep)) {
      return res.status(403).send('Доступ запрещён');
    }

    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      return res.status(404).send('Файл не найден');
    }

    return res.sendFile(targetPath);
  } catch (err) {
    return res.status(500).send('Ошибка чтения файла');
  }
});

app.get('/api/admin/overview', adminAuth, (req, res) => {
  const active = Array.from(activeWsSessions.values()).map(s => ({
    sessionId: s.sessionId,
    fullName: s.fullName,
    examName: s.examName || examState.currentExamTitle,
    startTime: s.startTime,
    violationsCount: s.violationsCount,
    trustScore: s.trustScore
  }));

  const archived = [];
  if (fs.existsSync(UPLOADS_DIR)) {
    const imageExtRegex = /\.(jpe?g|png|webp)$/i;
    const dirs = fs.readdirSync(UPLOADS_DIR, { withFileTypes: true }).filter(d => d.isDirectory());
    for (const dir of dirs) {
      const folderPath = path.join(UPLOADS_DIR, dir.name);
      const reportPath = path.join(folderPath, 'report.json');
      const logPath = path.join(folderPath, 'violations.log');
      const webcamDir = path.join(folderPath, 'webcam');
      const screensDir = path.join(folderPath, 'screens');

      let report = {
        sessionId: dir.name,
        fullName: dir.name,
        examName: examState.currentExamTitle,
        trustScore: '—',
        violationsCount: 0
      };
      if (fs.existsSync(reportPath)) {
        try {
          report = { ...report, ...JSON.parse(fs.readFileSync(reportPath, 'utf8')) };
        } catch (e) {}
      }

      const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
      const fromLog = parseViolationsFromLog(logText);

      if ((!report.violationsCount || report.violationsCount === 0) && fromLog.items.length > 0) {
        report.violationsCount = fromLog.items.length;
      }
      if ((report.trustScore === '—' || report.trustScore === undefined || report.trustScore === null) && fromLog.trustScore !== null) {
        report.trustScore = fromLog.trustScore;
      }
      if (!Array.isArray(report.violations) || report.violations.length === 0) {
        report.violations = fromLog.items;
      }

      const rootImages = fs.readdirSync(folderPath, { withFileTypes: true })
        .filter(f => f.isFile() && imageExtRegex.test(f.name))
        .map(f => f.name);

      const webcamFiles = [
        ...(fs.existsSync(webcamDir)
          ? fs.readdirSync(webcamDir).filter(f => imageExtRegex.test(f)).map(f => 'webcam/' + f)
          : []),
        ...rootImages.filter(f => !/screen/i.test(f))
      ];

      const screenFiles = [
        ...(fs.existsSync(screensDir)
          ? fs.readdirSync(screensDir).filter(f => imageExtRegex.test(f)).map(f => 'screens/' + f)
          : []),
        ...rootImages.filter(f => /screen/i.test(f))
      ];

      archived.push({
        folder: dir.name,
        ...report,
        logText,
        webcamFiles,
        screenFiles
      });
    }
  }

  res.json({
    examState,
    serverUrl: `http://localhost:${PORT}`,
    active,
    archived: archived.reverse()
  });
});

app.post('/api/admin/toggle-exam', adminAuth, (req, res) => {
  examState.isOpen = true;
  if (typeof req.body.currentExamTitle === 'string' && req.body.currentExamTitle.trim()) {
    examState.currentExamTitle = req.body.currentExamTitle.trim();
  }
  res.json({ status: 'ok', examState });
});

// ==========================================
// 3. ВСЁ ОСТАЛЬНОЕ — НАПРЯМУЮ В ISPRING
// ==========================================
const ISPRING_BASE_DOMAIN = 'https://leskadr.ispringonline.ru';

const ispringProxy = createProxyMiddleware({
  target: ISPRING_BASE_DOMAIN,
  changeOrigin: true,
  secure: true,
  ws: true,
  selfHandleResponse: true,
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
// 4. WEBSOCKET ДЛЯ ЛОГОВ И АКТИВНЫХ СЕССИЙ
// ==========================================
wss.on('connection', (ws) => {
  let currentSession = null;

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      if (data.type === 'INIT_SESSION') {
        const sessionFolder = sanitizeName(data.folderName);
        const targetDir = path.join(BASE_UPLOADS_DIR, sessionFolder);

        if (!examState.isOpen && !fs.existsSync(targetDir)) {
          ws.send(JSON.stringify({
            type: 'EXAM_CLOSED',
            message: 'Приём экзамена закрыт экзаменатором.'
          }));
          return;
        }

        if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

        const logPath = path.join(targetDir, 'violations.log');
        const existingLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
        const parsed = parseViolationsFromLog(existingLog);

        currentSession = {
          sessionId: sessionFolder,
          fullName: sessionFolder,
          examName: examState.currentExamTitle,
          startTime: new Date().toISOString(),
          violationsCount: parsed.items.length,
          trustScore: parsed.trustScore !== null ? parsed.trustScore : 100
        };

        activeWsSessions.set(ws, currentSession);
        console.log(`[СЕССИЯ ОТКРЫТА]: ${sessionFolder}`);
        return;
      }

      const folderName = currentSession ? currentSession.sessionId : 'Общие';
      writeViolationLog(folderName, data.type, data.message, currentSession);
    } catch (err) {
      console.error('WS Error:', err);
    }
  });

  ws.on('close', () => {
    activeWsSessions.delete(ws);
  });
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
  console.log(`Прокси iSpring: ${ISPRING_BASE_DOMAIN}`);
});