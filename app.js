'use strict';

/*
 * Cámara de bebés: emisor y receptor conectados por WebRTC sin servidor.
 *
 * La oferta y la respuesta SDP, que normalmente viajarían por un servidor de
 * señalización, se intercambian aquí como códigos QR (o texto copiado a mano).
 * No se usa STUN ni TURN: solo candidatos locales, así que ambos móviles deben
 * estar en la misma red.
 */

const $ = (id) => document.getElementById(id);

const PREFIX = 'CB1';            // versión del formato de los códigos
const ALARM_HOLD_MS = 2000;      // el fondo sigue resaltado este tiempo tras el último pico
const METER_FLOOR_DB = -60;      // extremo izquierdo del medidor
const DEFAULT_THRESHOLD_DB = -30;

/* ───────────────────────── Utilidades ───────────────────────── */

function show(viewId) {
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== viewId;
}

function setStatus(el, text, cls) {
  el.textContent = text;
  el.className = 'status' + (cls ? ' ' + cls : '');
}

function showError(el, err) {
  el.textContent = typeof err === 'string' ? err : describeError(err);
  el.hidden = false;
}

function describeError(err) {
  switch (err && err.name) {
    case 'NotAllowedError': return 'Permiso denegado. Permite el acceso a la cámara y al micrófono en el navegador y vuelve a intentarlo.';
    case 'NotFoundError':
    case 'OverconstrainedError': return 'No se ha encontrado cámara o micrófono en este dispositivo.';
    case 'NotReadableError': return 'La cámara o el micrófono están siendo usados por otra aplicación.';
    default: return 'Error: ' + (err && err.message ? err.message : err);
  }
}

function stopStream(stream) {
  if (stream) for (const t of stream.getTracks()) t.stop();
}

/* Mantiene la pantalla encendida mientras la página esté visible. */
let wakeLock = null;
async function keepAwake() {
  if (!('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
  } catch (_) { /* batería baja, etc. */ }
}
document.addEventListener('visibilitychange', () => {
  if (wakeLock && document.visibilityState === 'visible') keepAwake();
});

/* ─────────────── Códigos de emparejamiento (SDP comprimido) ─────────────── */

/*
 * Base32 (A-Z, 2-7): cabe en el modo alfanumérico de los QR, que es más denso
 * que el modo binario con base64, y además se puede copiar y pegar sin riesgo.
 */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function toBase32(bytes) {
  let out = '', acc = 0, bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(acc >> bits) & 31]; }
    acc &= (1 << bits) - 1;
  }
  if (bits) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

function fromBase32(text) {
  const out = [];
  let acc = 0, bits = 0;
  for (const ch of text) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error('carácter no válido');
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
    acc &= (1 << bits) - 1;
  }
  return Uint8Array.from(out);
}

/*
 * Quita del SDP que se transmite las líneas prescindibles (extensiones RTP
 * opcionales y atributos redundantes) para que el código QR sea menos denso.
 * El otro extremo simplemente negocia sin ellas.
 */
const KEEP_EXTMAP = /abs-send-time|transport-wide-cc|sdes:mid|video-orientation/;
const DROP_LINE = /^a=(msid-semantic|rtcp:|ice-options|extmap-allow-mixed|rtcp-xr|ssrc:\d+ msid:)/;

function slimSdp(sdp) {
  return sdp.split(/\r?\n/)
    .filter((l) => l && !DROP_LINE.test(l) && (!l.startsWith('a=extmap:') || KEEP_EXTMAP.test(l)))
    .join('\r\n') + '\r\n';
}

async function transform(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

async function encodeSignal(desc) {
  const raw = new TextEncoder().encode(slimSdp(desc.sdp));
  const packed = await transform(raw, new CompressionStream('deflate-raw'));
  return PREFIX + (desc.type === 'offer' ? 'O' : 'A') + toBase32(packed);
}

/* Devuelve la descripción si `text` es un código del tipo esperado; si no, null. */
async function decodeSignal(text, type) {
  text = (text || '').replace(/\s+/g, '').toUpperCase();
  const head = PREFIX + (type === 'offer' ? 'O' : 'A');
  if (!text.startsWith(head)) return null;
  try {
    const raw = await transform(fromBase32(text.slice(head.length)), new DecompressionStream('deflate-raw'));
    const sdp = new TextDecoder().decode(raw);
    return sdp.startsWith('v=0') ? { type, sdp } : null;
  } catch (_) {
    return null;
  }
}

function drawQr(canvas, text) {
  const qr = qrcode(0, 'L');
  qr.addData(text, 'Alphanumeric');
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  const scale = Math.max(4, Math.ceil(900 / (n + quiet * 2)));
  canvas.width = canvas.height = (n + quiet * 2) * scale;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
    }
  }
}

/*
 * Busca códigos QR en un <video> hasta que `onText` devuelva true.
 * Usa el detector nativo del navegador si existe y jsQR en caso contrario.
 * Devuelve una función para detener el escaneo.
 */
function startScanner(video, onText) {
  let stopped = false;
  let native = null;
  if ('BarcodeDetector' in window) {
    try { native = new BarcodeDetector({ formats: ['qr_code'] }); } catch (_) { native = null; }
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  async function readFrame() {
    if (video.readyState < 2 || !video.videoWidth) return null;
    if (native) {
      try {
        const found = await native.detect(video);
        return found.length ? found[0].rawValue : null;
      } catch (_) {
        native = null; // sin soporte real: pasamos a jsQR
      }
    }
    const k = Math.min(1, 1000 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * k);
    canvas.height = Math.round(video.videoHeight * k);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
    return hit ? hit.data : null;
  }

  (async function loop() {
    while (!stopped) {
      let text = null;
      try { text = await readFrame(); } catch (_) { /* fotograma ilegible */ }
      if (stopped) return;
      if (text && await onText(text)) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  })();

  return () => { stopped = true; };
}

/* ───────────────────────── WebRTC común ───────────────────────── */

function newPeer() {
  // Sin iceServers: solo candidatos de la red local, ningún servidor externo.
  return new RTCPeerConnection({ iceServers: [] });
}

/* El código QR debe contener todos los candidatos: esperamos a tenerlos. */
function iceGatheringDone(pc, timeoutMs = 4000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    }
    function check() { if (pc.iceGatheringState === 'complete') done(); }
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/* Deja un solo códec por pista para que el SDP (y por tanto el QR) sea pequeño. */
function slimCodecs(pc) {
  for (const tr of pc.getTransceivers()) {
    const kind = tr.sender.track && tr.sender.track.kind;
    if (!kind || !tr.setCodecPreferences || !RTCRtpReceiver.getCapabilities) continue;
    const wanted = kind === 'video' ? ['video/vp8', 'video/rtx'] : ['audio/opus'];
    const codecs = RTCRtpReceiver.getCapabilities(kind).codecs
      .filter((c) => wanted.includes(c.mimeType.toLowerCase()));
    if (codecs.some((c) => c.mimeType.toLowerCase() === wanted[0])) {
      try { tr.setCodecPreferences(codecs); } catch (_) { /* se queda la lista completa */ }
    }
  }
}

/* ───────────────────────── Emisor ───────────────────────── */

const tx = { stream: null, pc: null, stopScan: null, facing: 'environment', busy: false };

async function startTx() {
  show('tx');
  keepAwake();
  try {
    tx.stream = await navigator.mediaDevices.getUserMedia({
      video: txVideoConstraints(),
      // Sin procesado de voz: queremos oír la habitación tal cual, y que el
      // nivel no varíe por la ganancia automática.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (err) {
    setStatus($('tx-status'), 'Sin cámara', 'bad');
    showError($('tx-error'), err);
    return;
  }
  $('tx-preview').srcObject = tx.stream;
  await txNewOffer();
}

function txVideoConstraints() {
  return { facingMode: { ideal: tx.facing }, width: { ideal: 1280 }, height: { ideal: 720 } };
}

async function txNewOffer() {
  if (tx.stopScan) tx.stopScan();
  if (tx.pc) { tx.pc.onconnectionstatechange = null; tx.pc.close(); }
  $('tx-pair').hidden = false;
  $('tx-manual').hidden = false;
  $('tx-dim').hidden = true;
  $('tx-tip').hidden = true;
  $('tx-paste').value = '';
  setStatus($('tx-status'), 'Generando código…');

  const pc = tx.pc = newPeer();
  for (const track of tx.stream.getTracks()) pc.addTrack(track, tx.stream);
  slimCodecs(pc);

  pc.onconnectionstatechange = () => {
    if (pc !== tx.pc) return;
    switch (pc.connectionState) {
      case 'connected':
        if (tx.stopScan) tx.stopScan();
        $('tx-pair').hidden = true;
        $('tx-manual').hidden = true;
        $('tx-error').hidden = true;
        $('tx-dim').hidden = false;
        $('tx-tip').hidden = false;
        setStatus($('tx-status'), 'Emitiendo', 'ok');
        break;
      case 'disconnected':
        setStatus($('tx-status'), 'Reconectando…', 'bad');
        break;
      case 'failed':
        // No hay forma de renegociar sin señalización: volvemos a emparejar.
        $('dim').hidden = true;
        txNewOffer();
        break;
    }
  };

  await pc.setLocalDescription(await pc.createOffer());
  await iceGatheringDone(pc);
  if (pc !== tx.pc) return;

  const code = await encodeSignal(pc.localDescription);
  drawQr($('tx-qr'), code);
  $('tx-code').value = code;
  setStatus($('tx-status'), 'Esperando al receptor');

  // La propia cámara que se emite sirve para leer el QR de respuesta.
  tx.stopScan = startScanner($('tx-preview'), txAcceptAnswer);
}

async function txAcceptAnswer(text) {
  const pc = tx.pc;
  if (tx.busy || !pc || pc.signalingState !== 'have-local-offer') return false;
  const answer = await decodeSignal(text, 'answer');
  if (!answer) return false;
  tx.busy = true;
  try {
    await pc.setRemoteDescription(answer);
    setStatus($('tx-status'), 'Conectando…');
    $('tx-error').hidden = true;
    return true;
  } catch (err) {
    // Código de un emparejamiento anterior u otro emisor.
    showError($('tx-error'), 'Ese código no corresponde a este emparejamiento. Vuelve a escanear el código del emisor desde el receptor.');
    return false;
  } finally {
    tx.busy = false;
  }
}

async function txFlipCamera() {
  const old = tx.stream && tx.stream.getVideoTracks()[0];
  if (!old) return;
  tx.facing = tx.facing === 'environment' ? 'user' : 'environment';
  old.stop(); // muchos móviles no permiten abrir dos cámaras a la vez
  try {
    const fresh = (await navigator.mediaDevices.getUserMedia({ video: txVideoConstraints() })).getVideoTracks()[0];
    tx.stream.removeTrack(old);
    tx.stream.addTrack(fresh);
    const sender = tx.pc && tx.pc.getSenders().find((s) => s.track === old);
    if (sender) await sender.replaceTrack(fresh);
    $('tx-preview').srcObject = tx.stream;
  } catch (err) {
    showError($('tx-error'), err);
  }
}

/* ───────────────────────── Receptor ───────────────────────── */

const rx = {
  pc: null, cam: null, stopScan: null, busy: false,
  audioCtx: null, meterTimer: null, alarmUntil: 0, threshold: DEFAULT_THRESHOLD_DB,
};

async function startRx() {
  show('rx');
  keepAwake();
  // Se crea aquí, dentro del gesto del usuario, para que el navegador lo permita.
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC && !rx.audioCtx) rx.audioCtx = new AC();
  await rxBeginPairing();
}

async function rxBeginPairing() {
  rxTeardown();
  $('rx-scan').hidden = false;
  $('rx-answer').hidden = true;
  $('rx-monitor').hidden = true;
  $('rx-manual').hidden = false;
  $('rx-error').hidden = true;
  $('rx-paste').value = '';
  $('rx-code').value = '';
  setStatus($('rx-status'), 'Esperando el código del emisor');

  try {
    rx.cam = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    $('rx-cam').srcObject = rx.cam;
    rx.stopScan = startScanner($('rx-cam'), rxAcceptOffer);
  } catch (err) {
    // Sin cámara aún se puede emparejar pegando el código a mano.
    $('rx-scan').hidden = true;
    $('rx-manual').open = true;
    showError($('rx-error'), describeError(err) + ' Puedes emparejar con códigos de texto.');
  }
}

function rxTeardown() {
  if (rx.stopScan) { rx.stopScan(); rx.stopScan = null; }
  stopStream(rx.cam); rx.cam = null;
  $('rx-cam').srcObject = null;
  if (rx.pc) { rx.pc.onconnectionstatechange = null; rx.pc.close(); rx.pc = null; }
  clearInterval(rx.meterTimer); rx.meterTimer = null;
  $('rx-video').srcObject = null;
  $('rx-lost').hidden = true;
  document.body.classList.remove('alarm', 'lost');
}

async function rxAcceptOffer(text) {
  if (rx.busy || rx.pc) return false;
  const offer = await decodeSignal(text, 'offer');
  if (!offer) return false;
  rx.busy = true;
  try {
    const pc = newPeer();
    const remote = new MediaStream();
    pc.ontrack = (e) => {
      remote.addTrack(e.track);
      if ($('rx-video').srcObject !== remote) $('rx-video').srcObject = remote;
      if (e.track.kind === 'audio') rxStartMeter(e.track);
    };
    await pc.setRemoteDescription(offer);
    await pc.setLocalDescription(await pc.createAnswer());
    await iceGatheringDone(pc);

    rx.pc = pc;
    pc.onconnectionstatechange = () => rxOnState(pc);

    if (rx.stopScan) { rx.stopScan(); rx.stopScan = null; }
    stopStream(rx.cam); rx.cam = null;

    const code = await encodeSignal(pc.localDescription);
    drawQr($('rx-qr'), code);
    $('rx-code').value = code;
    $('rx-scan').hidden = true;
    $('rx-answer').hidden = false;
    $('rx-error').hidden = true;
    setStatus($('rx-status'), 'Esperando al emisor');
    rxOnState(pc);
    return true;
  } catch (err) {
    showError($('rx-error'), err);
    return false;
  } finally {
    rx.busy = false;
  }
}

function rxOnState(pc) {
  if (pc !== rx.pc) return;
  switch (pc.connectionState) {
    case 'connected':
      $('rx-answer').hidden = true;
      $('rx-manual').hidden = true;
      $('rx-monitor').hidden = false;
      $('rx-lost').hidden = true;
      document.body.classList.remove('lost');
      setStatus($('rx-status'), 'Conectado', 'ok');
      rxPlay();
      break;
    case 'disconnected':
      setStatus($('rx-status'), 'Reconectando…', 'bad');
      break;
    case 'failed':
      // Un vigilabebés mudo sin avisar sería peligroso: la pérdida se ve y se nota.
      setStatus($('rx-status'), 'Conexión perdida', 'bad');
      $('rx-lost').hidden = false;
      document.body.classList.remove('alarm');
      document.body.classList.add('lost');
      if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]);
      break;
  }
}

async function rxPlay() {
  const video = $('rx-video');
  if (rx.audioCtx && rx.audioCtx.state === 'suspended') rx.audioCtx.resume().catch(() => {});
  try {
    await video.play();
    $('rx-unmute').hidden = true;
  } catch (_) {
    // El navegador exige un toque para reproducir con sonido.
    $('rx-unmute').hidden = false;
  }
}

/* Medidor de nivel del sonido recibido y resaltado del fondo. */
function rxStartMeter(track) {
  clearInterval(rx.meterTimer);
  if (!rx.audioCtx) return;
  const source = rx.audioCtx.createMediaStreamSource(new MediaStream([track]));
  const analyser = rx.audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser); // sin conectar a la salida: el sonido sale por el <video>
  const buf = new Float32Array(analyser.fftSize);
  let shown = METER_FLOOR_DB;

  rx.meterTimer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const db = Math.max(METER_FLOOR_DB, 10 * Math.log10(sum / buf.length + 1e-12));
    rx.levelDb = db;

    shown = Math.max(db, shown - 1.5); // sube al instante, baja suave
    $('rx-level').style.width = dbToPercent(shown) + '%';

    const now = Date.now();
    if (db >= rx.threshold) {
      if (now > rx.alarmUntil && navigator.vibrate) navigator.vibrate(200);
      rx.alarmUntil = now + ALARM_HOLD_MS;
    }
    const lost = document.body.classList.contains('lost');
    document.body.classList.toggle('alarm', !lost && now < rx.alarmUntil);
  }, 50);
}

function dbToPercent(db) {
  return Math.min(100, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB * 100));
}

function rxSetThreshold(db) {
  rx.threshold = db;
  $('rx-thr').value = db;
  $('rx-thr-out').textContent = db + ' dB';
  $('rx-mark').style.left = dbToPercent(db) + '%';
  try { localStorage.setItem('umbral', String(db)); } catch (_) { /* modo privado */ }
}

/* ───────────────────────── Eventos de la interfaz ───────────────────────── */

function copyFrom(textarea, button) {
  const done = () => {
    const label = button.textContent;
    button.textContent = 'Copiado';
    setTimeout(() => { button.textContent = label; }, 1500);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(textarea.value).then(done, () => { textarea.select(); });
  } else {
    textarea.select();
    if (document.execCommand('copy')) done();
  }
}

function init() {
  const supported = window.isSecureContext && navigator.mediaDevices &&
    window.RTCPeerConnection && window.CompressionStream;
  if (!supported) {
    showError($('home-error'), window.isSecureContext
      ? 'Este navegador es demasiado antiguo para esta aplicación. Actualízalo o prueba con Chrome, Safari o Firefox recientes.'
      : 'El navegador solo permite usar la cámara en páginas servidas por HTTPS. Abre esta página desde una dirección https://');
    $('btn-tx').disabled = $('btn-rx').disabled = true;
    return;
  }

  $('btn-tx').onclick = startTx;
  $('btn-rx').onclick = startRx;
  for (const b of document.querySelectorAll('[data-back]')) b.onclick = () => location.reload();

  $('tx-flip').onclick = txFlipCamera;
  $('tx-dim').onclick = () => { $('dim').hidden = false; };
  $('dim').onclick = () => { $('dim').hidden = true; };
  $('tx-copy').onclick = () => copyFrom($('tx-code'), $('tx-copy'));
  $('tx-use').onclick = async () => {
    if (!await txAcceptAnswer($('tx-paste').value) && $('tx-error').hidden) {
      showError($('tx-error'), 'Ese texto no es un código de receptor válido.');
    }
  };

  $('rx-copy').onclick = () => copyFrom($('rx-code'), $('rx-copy'));
  $('rx-use').onclick = async () => {
    if (!await rxAcceptOffer($('rx-paste').value) && $('rx-error').hidden) {
      showError($('rx-error'), 'Ese texto no es un código de emisor válido.');
    }
  };
  $('rx-unmute').onclick = rxPlay;
  $('rx-repair').onclick = rxBeginPairing;
  $('rx-mute').onclick = () => {
    const video = $('rx-video');
    video.muted = !video.muted;
    $('rx-mute').textContent = video.muted ? 'Activar altavoz' : 'Silenciar altavoz';
  };
  $('rx-thr').oninput = (e) => rxSetThreshold(Number(e.target.value));

  const root = document.documentElement;
  if (root.requestFullscreen) {
    $('rx-full').onclick = () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else root.requestFullscreen().catch(() => {});
    };
  } else {
    $('rx-full').hidden = true;
  }

  let saved = NaN;
  try { saved = Number(localStorage.getItem('umbral') || NaN); } catch (_) { /* modo privado */ }
  rxSetThreshold(Number.isFinite(saved) ? saved : DEFAULT_THRESHOLD_DB);

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
