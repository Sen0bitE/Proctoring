let ws = null;
let trustScore = 100;
let studentFolderName = 'Общие';
let isProctoringActive = false;

let userStream = null;
let screenStream = null;
let cocoModel = null;
let faceMesh = null;
let snapshotInterval = null;

const setupModal = document.getElementById('setup-modal');
const examWrapper = document.getElementById('exam-wrapper');
const startBtn = document.getElementById('start-btn');
const beginProctoringBtn = document.getElementById('begin-proctoring-btn');
const preExamControls = document.getElementById('pre-exam-controls');
const activeTrustControls = document.getElementById('active-trust-controls');
const statusDot = document.getElementById('status-dot');

const deviceInfo = document.getElementById('device-info');
const trustFill = document.getElementById('trust-fill');
const trustLabel = document.getElementById('trust-label');
const webcam = document.getElementById('webcam-preview');
const canvas = document.getElementById('snapshot-canvas');
const testFrame = document.getElementById('test-frame');
const studentDisplay = document.getElementById('student-display');

const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) 
                 || (navigator.maxTouchPoints && navigator.maxTouchPoints > 2);


                 if (window.self !== window.top) {
  // Мы находимся внутри iframe — не запускаем второй прокторинг
  throw new Error('Proctor script blocked inside iframe');
}
function getTodayDateString() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function initAI() {
  try {
    deviceInfo.textContent = 'Инициализация нейросетей...';

    cocoModel = await cocoSsd.load();

    faceMesh = new FaceMesh({
      locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${file}`
    });

    faceMesh.setOptions({
      maxNumFaces: 2,
      refineLandmarks: true,
      minDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5
    });

    faceMesh.onResults(onFaceMeshResults);

    deviceInfo.textContent = isMobile 
      ? 'Модели готовы (мобильный режим)' 
      : 'Модели готовы (компьютерный режим)';

    startBtn.disabled = false;
    startBtn.textContent = 'Перейти к входу в iSpring';
  } catch (err) {
    console.error('Ошибка загрузки ИИ:', err);
    deviceInfo.textContent = 'Ошибка загрузки ИИ-моделей.';
  }
}

initAI();

const photoQueue = [];
let isSendingPhoto = false;

async function processPhotoQueue() {
  if (isSendingPhoto || photoQueue.length === 0) return;
  isSendingPhoto = true;

  const item = photoQueue.shift();
  try {
    await fetch('/proctor-api/upload-snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(item)
    });
  } catch (err) {
    console.error('Ошибка сохранения снимка:', err);
  } finally {
    isSendingPhoto = false;
    if (photoQueue.length > 0) {
      setTimeout(processPhotoQueue, 60);
    }
  }
}

function capturePhoto(isViolation = false, violationType = '') {
  if (!isProctoringActive || !webcam || webcam.videoWidth === 0) return;

  canvas.width = 480;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(webcam, 0, 0, canvas.width, canvas.height);

  const imageBase64 = canvas.toDataURL('image/jpeg', 0.70);

  photoQueue.push({
    imageBase64,
    folderName: studentFolderName,
    isViolation,
    violationType
  });

  processPhotoQueue();
}

function logViolation(type, reason, penalty) {
  if (!isProctoringActive) return;

  const message = `${reason} (-${penalty}%) | Доверие: ${trustScore}%`;

  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, message }));
  } else {
    fetch('/proctor-api/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folderName: studentFolderName,
        type,
        message
      })
    }).catch((e) => console.error('Ошибка HTTP-лога:', e));
  }
}

function connectWS() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${protocol}//${window.location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({
      type: 'INIT_SESSION',
      folderName: studentFolderName
    }));
  };
}

function penalize(penalty, type, reason) {
  if (!isProctoringActive) return;

  trustScore = Math.max(0, trustScore - penalty);
  trustLabel.textContent = `${trustScore}%`;
  trustFill.style.width = `${trustScore}%`;

  if (trustScore > 75) {
    trustFill.style.background = '#10b981';
  } else if (trustScore > 45) {
    trustFill.style.background = '#eab308';
  } else {
    trustFill.style.background = '#ef4444';
  }

  capturePhoto(true, reason);
  logViolation(type, reason, penalty);
}

// ЭТАП 1: Вход в iSpring (прокторинг на паузе)
startBtn.addEventListener('click', async () => {
  const fioInput = document.getElementById('student-fio').value.trim();

  if (!fioInput) {
    alert('Пожалуйста, укажите ФИО.');
    return;
  }

  const examDate = getTodayDateString();
  studentFolderName = `[${fioInput}, ${examDate}]`;
  studentDisplay.textContent = `${fioInput} (${examDate}) — Ожидание старта`;

  try {
    connectWS();

    userStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: 640, height: 480 },
      audio: true
    });
    webcam.srcObject = userStream;
    await webcam.play();

    if (!isMobile) {
      screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'monitor' }
      });

      screenStream.getVideoTracks()[0].onended = () => {
        penalize(20, 'SCREEN_STOPPED', 'Остановка демонстрации экрана');
      };
    }

    // Открываем страницу входа iSpring напрямую через проксированный корень
    testFrame.src = '/login?logoff=1';

    setupModal.classList.add('hidden');
    examWrapper.classList.remove('hidden');

  } catch (err) {
    alert('Ошибка доступа к устройствам: ' + err.message);
  }
});

// ЭТАП 2: Активация контроля после входа и открытия теста
beginProctoringBtn.addEventListener('click', () => {
  isProctoringActive = true;

  if (!ws || ws.readyState !== WebSocket.OPEN) {
    connectWS();
  }

  preExamControls.classList.add('hidden');
  activeTrustControls.classList.remove('hidden');

  statusDot.style.background = '#10b981';
  statusDot.style.boxShadow = '0 0 0 3px rgba(16, 185, 129, 0.2)';
  statusDot.style.animation = 'pulse 1.8s infinite';

  const fioInput = document.getElementById('student-fio').value.trim();
  const examDate = getTodayDateString();
  studentDisplay.textContent = `${fioInput} (${examDate}) — Контроль активен`;

  if (document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen().catch(() => {});
  }

  startAudioDetection(userStream);
  attachGuards();
  startVideoProcessing();

  capturePhoto(false, 'фото студента');
  snapshotInterval = setInterval(() => {
    capturePhoto(false, 'фото студента');
  }, 10000);
});

async function startVideoProcessing() {
  const camera = new Camera(webcam, {
    onFrame: async () => {
      if (isProctoringActive) {
        await faceMesh.send({ image: webcam });
      }
    },
    width: 640,
    height: 480
  });
  camera.start();

  setInterval(() => {
    if (isProctoringActive) detectPhone();
  }, 1500);
}

let headCounter = 0;
let gazeCounter = 0;
let noFaceCounter = 0;

function onFaceMeshResults(results) {
  if (!isProctoringActive) return;

  // 1. Отсутствие лица (ждем ~1.5 секунды, чтобы не штрафовать за случайный наклон)
  if (!results.multiFaceLandmarks || results.multiFaceLandmarks.length === 0) {
    noFaceCounter++;
    if (noFaceCounter > 25) {
      penalize(5, 'FACE_MISSING', 'Лицо не обнаружено в кадре');
      noFaceCounter = 0;
    }
    return;
  }
  noFaceCounter = Math.max(0, noFaceCounter - 2);

  // 2. Второе лицо в кадре
  if (results.multiFaceLandmarks.length > 1) {
    penalize(10, 'MULTIPLE_FACES', 'Посторонний человек в кадре');
    return;
  }

  const lm = results.multiFaceLandmarks[0];

  // --------------------------------------------------------
  // А. ПОВОРОТ И НАКЛОН ГОЛОВЫ (СМЯГЧЕННЫЕ ПОРОГИ)
  // --------------------------------------------------------
  const nose = lm[1];
  const glabella = lm[168];
  const chin = lm[152];
  const cameraLeftCheek = lm[234];
  const cameraRightCheek = lm[454];

  const distToCameraLeft = Math.abs(nose.x - cameraLeftCheek.x);
  const distToCameraRight = Math.abs(cameraRightCheek.x - nose.x);
  const yawRatio = distToCameraLeft / (distToCameraRight + 0.0001);

  const upperDist = Math.abs(nose.y - glabella.y);
  const lowerDist = Math.abs(chin.y - nose.y);
  const pitchRatio = upperDist / (lowerDist + 0.0001);

  // Расширенный коридор (срабатывает только при реальном повороте > 25-30°)
  const headTurnedLeft  = yawRatio > 1.75; // Было 1.34
  const headTurnedRight = yawRatio < 0.57; // Было 0.74
  const headTiltedDown  = pitchRatio > 1.30; // Было 1.12
  const headTiltedUp    = pitchRatio < 0.36; // Было 0.44

  const isHeadViolating = headTurnedLeft || headTurnedRight || headTiltedDown || headTiltedUp;

  if (isHeadViolating) {
    headCounter++;
    // Требуется ~1.5 - 2 секунды непрерывного удержания позы (было 5 кадров)
    if (headCounter > 25) {
      let reason = 'Поворот головы';
      if (headTurnedLeft) reason = 'Поворот головы влево';
      else if (headTurnedRight) reason = 'Поворот головы вправо';
      else if (headTiltedDown) reason = 'Наклон головы вниз';
      else if (headTiltedUp) reason = 'Голова запрокинута вверх';

      penalize(3, 'HEAD_POSE', reason);
      headCounter = 0;
    }
  } else {
    headCounter = Math.max(0, headCounter - 2);
  }

  // --------------------------------------------------------
  // Б. ТРЕКИНГ ВЗГЛЯДА (РАСШИРЕННАЯ ЗОНА ЧТЕНИЯ МОНИТОРА)
  // --------------------------------------------------------
  const rIris = lm[468];
  const rInner = lm[133];
  const rOuter = lm[33];
  const rEyeCenter = { x: (rOuter.x + rInner.x) / 2, y: (lm[159].y + lm[145].y) / 2 };
  const rEyeWidth = Math.abs(rInner.x - rOuter.x);
  const rEyeHeight = Math.abs(lm[145].y - lm[159].y);

  const lIris = lm[473];
  const lInner = lm[362];
  const lOuter = lm[263];
  const lEyeCenter = { x: (lInner.x + lOuter.x) / 2, y: (lm[386].y + lm[374].y) / 2 };
  const lEyeWidth = Math.abs(lOuter.x - lInner.x);
  const lEyeHeight = Math.abs(lm[374].y - lm[386].y);

  const rShiftX = (rIris.x - rEyeCenter.x) / (rEyeWidth + 0.0001);
  const rShiftY = (rIris.y - rEyeCenter.y) / (rEyeHeight + 0.0001);
  const lShiftX = (lIris.x - lEyeCenter.x) / (lEyeWidth + 0.0001);
  const lShiftY = (lIris.y - lEyeCenter.y) / (lEyeHeight + 0.0001);

  const avgShiftX = (rShiftX + lShiftX) / 2;
  const avgShiftY = (rShiftY + lShiftY) / 2;

  // Разрешаем свободно читать текст по всей ширине и высоте монитора
  const gazeDown  = avgShiftY > 0.25;  // Было 0.17 (теперь ловит только взгляд под стол/в телефон)
  const gazeUp    = avgShiftY < -0.26; // Было -0.19
  const gazeLeft  = avgShiftX > 0.22;  // Было 0.13 (теперь ловит только явный увод глаз за пределы экрана)
  const gazeRight = avgShiftX < -0.22; // Было -0.13

  const isGazeViolating = (gazeDown || gazeUp || gazeLeft || gazeRight) && !isHeadViolating;

  if (isGazeViolating) {
    gazeCounter++;
    // Требуется ~1.5 - 2 секунды непрерывного взгляда в сторону
    if (gazeCounter > 25) {
      let reason = 'Отвод взгляда от экрана';
      if (gazeDown) reason = 'Взгляд опущен вниз (телефон или стол)';
      else if (gazeUp) reason = 'Взгляд направлен вверх от экрана';
      else if (gazeLeft) reason = 'Взгляд отведен влево';
      else if (gazeRight) reason = 'Взгляд отведен вправо';

      penalize(2, 'GAZE_AWAY', reason);
      gazeCounter = 0;
    }
  } else {
    gazeCounter = Math.max(0, gazeCounter - 2);
  }
}

let phoneCooldown = false;
async function detectPhone() {
  if (!isProctoringActive || !cocoModel || !webcam.videoWidth || phoneCooldown) return;

  const predictions = await cocoModel.detect(webcam);
  const phone = predictions.find(p => p.class === 'cell phone' && p.score > 0.48);

  if (phone) {
    penalize(15, 'PHONE_DETECTED', 'Обнаружен телефон в руках');
    phoneCooldown = true;
    setTimeout(() => { phoneCooldown = false; }, 5000);
  }
}

function attachGuards() {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && isProctoringActive) {
      penalize(10, 'PAGE_HIDDEN', 'Переход на стороннюю вкладку');
    }
  });

  window.addEventListener('blur', () => {
    if (!isProctoringActive) return;
    setTimeout(() => {
      if (document.activeElement !== testFrame && !document.hasFocus()) {
        penalize(5, 'WINDOW_BLUR', 'Окно экзамена потеряло фокус');
      }
    }, 150);
  });

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && isProctoringActive) {
      penalize(5, 'FULLSCREEN_EXIT', 'Выход из полноэкранного режима');
    }
  });

  document.addEventListener('contextmenu', (e) => e.preventDefault());
}

function startAudioDetection(stream) {
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const analyser = audioCtx.createAnalyser();
  const mic = audioCtx.createMediaStreamSource(stream);
  mic.connect(analyser);

  analyser.fftSize = 512;
  const data = new Uint8Array(analyser.frequencyBinCount);
  let audioCooldown = false;

  function track() {
    if (isProctoringActive) {
      analyser.getByteFrequencyData(data);
      let total = 0;
      for (let i = 0; i < data.length; i++) total += data[i];
      let avg = total / data.length;

      if (avg > 48 && !audioCooldown) {
        penalize(3, 'LOUD_AUDIO', 'Посторонний шум или разговор');
        audioCooldown = true;
        setTimeout(() => { audioCooldown = false; }, 4000);
      }
    }
    requestAnimationFrame(track);
  }
  track();
}