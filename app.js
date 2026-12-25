'use strict';

/*
 * Cámara de bebés: emisor y receptor conectados por WebRTC sin servidor.
 *
 * Los datos de conexión, que normalmente viajarían por un servidor de
 * señalización, se intercambian aquí como códigos QR (o texto copiado a mano).
 * No se usa STUN ni TURN: solo candidatos locales, así que ambos móviles deben
 * estar en la misma red.
 */

const $ = (id) => document.getElementById(id);

const PREFIX = 'CB3';            // versión del formato de los códigos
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

/*
 * Mantiene la pantalla encendida. Si el móvil se bloquea, el navegador detiene
 * la cámara y la conexión se pierde sin remedio, así que el bloqueo se pide,
 * se vuelve a pedir cada vez que el sistema lo suelta (al cambiar de
 * aplicación, al aparecer un diálogo de permisos…) y se avisa si no se consigue.
 */
const awake = { wanted: false, pending: false, lock: null, error: '' };

async function keepAwake() {
  awake.wanted = true;
  if (awake.lock || awake.pending || document.visibilityState !== 'visible') return;
  awake.pending = true;
  if (!('wakeLock' in navigator)) {
    awake.error = 'este navegador no lo permite';
  } else {
    try {
      const lock = await navigator.wakeLock.request('screen');
      awake.lock = lock;
      awake.error = '';
      lock.addEventListener('release', () => {
        if (awake.lock === lock) awake.lock = null;
        keepAwake();
      });
    } catch (err) {
      awake.error = err.name === 'NotAllowedError' ? 'el sistema lo ha denegado (¿ahorro de batería activado?)' : String(err.message || err);
    }
  }
  awake.pending = false;
  const warn = $('awake-warn');
  warn.hidden = !!awake.lock;
  if (!awake.lock) {
    warn.textContent = 'No se puede mantener la pantalla encendida: ' + awake.error + '. Si este móvil se bloquea, ' +
      'la conexión se corta. Desactiva el ahorro de batería o alarga el tiempo de bloqueo de pantalla en los ajustes.';
  }
}
document.addEventListener('visibilitychange', () => { if (awake.wanted) keepAwake(); });
setInterval(() => { if (awake.wanted && !awake.lock) keepAwake(); }, 5000);

/* ─────────────── Códigos de emparejamiento ─────────────── */

/*
 * Un SDP completo ocupa varios kilobytes, pero casi todo es predecible. Lo
 * único que cada móvil necesita saber del otro es:
 *   - las credenciales ICE (ufrag y contraseña),
 *   - la huella del certificado DTLS (32 bytes),
 *   - su dirección y puerto en la red local,
 *   - y, del emisor, qué números usa para Opus, VP8 y la extensión de control
 *     de congestión.
 * Eso es lo que viaja en el QR (unos 65-80 bytes). Con esos datos cada lado
 * reconstruye, a partir de una plantilla fija, el SDP remoto que el navegador
 * exige (ver buildRemoteSdp).
 */

/* Base32 (A-Z, 2-7): cabe en el modo alfanumérico de los QR y se copia sin riesgo. */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/* Alfabeto que la norma ICE permite en ufrag y contraseña: 6 bits por carácter. */
const ICE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function packBits(values, width) {
  const out = [];
  let acc = 0, bits = 0;
  for (const v of values) {
    acc = (acc << width) | v;
    bits += width;
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
    acc &= (1 << bits) - 1;
  }
  if (bits) out.push((acc << (8 - bits)) & 255);
  return out;
}

function unpackBits(bytes, width, count) {
  const out = [];
  let acc = 0, bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= width && out.length < count) { bits -= width; out.push((acc >> bits) & ((1 << width) - 1)); }
    acc &= (1 << bits) - 1;
  }
  return out;
}

function toBase32(bytes) {
  const n = Math.ceil(bytes.length * 8 / 5);
  return unpackBits([...bytes, 0], 5, n).map((v) => B32[v]).join('');
}

function fromBase32(text) {
  const values = Array.from(text, (ch) => {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error('carácter no válido');
    return v;
  });
  return packBits(values, 5).slice(0, Math.floor(text.length * 5 / 8));
}

const UUID_RE = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/i;
const hex2 = (b) => b.toString(16).padStart(2, '0');
const hexToBytes = (h) => h.match(/../g).map((x) => parseInt(x, 16));

function ipv6ToBytes(addr) {
  const [head, tail] = addr.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = tail === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b];
  if (groups.length !== 8) throw new Error('IPv6 no válida');
  return groups.flatMap((g) => { const v = parseInt(g, 16); return [v >> 8, v & 255]; });
}

/* Dirección → [tipo, ...bytes]. Tipos: 4 IPv4, 6 IPv6, 1 nombre mDNS (UUID), 0 texto. */
function addrToBytes(addr) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) return [4, ...addr.split('.').map(Number)];
  const m = UUID_RE.exec(addr);
  if (m) return [1, ...hexToBytes(m.slice(1).join(''))];
  if (addr.includes(':')) return [6, ...ipv6ToBytes(addr)];
  const raw = [...new TextEncoder().encode(addr)];
  return [0, raw.length, ...raw];
}

function readAddr(bytes, pos) {
  const kind = bytes[pos++];
  if (kind === 4) return [bytes.slice(pos, pos + 4).join('.'), pos + 4];
  if (kind === 1) {
    const h = bytes.slice(pos, pos + 16).map(hex2).join('');
    return [`${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`, pos + 16];
  }
  if (kind === 6) {
    const g = [];
    for (let i = 0; i < 16; i += 2) g.push(((bytes[pos + i] << 8) | bytes[pos + i + 1]).toString(16));
    return [g.join(':'), pos + 16];
  }
  if (kind === 0) {
    const len = bytes[pos++];
    return [new TextDecoder().decode(Uint8Array.from(bytes.slice(pos, pos + len))), pos + len];
  }
  throw new Error('dirección desconocida');
}

/* Extrae de nuestro propio SDP local los pocos datos que hay que transmitir. */
function parseLocalSdp(sdp) {
  const lines = sdp.split(/\r?\n/);
  const find = (re, from = 0) => {
    for (let i = from; i < lines.length; i++) { const m = re.exec(lines[i]); if (m) return m; }
    return null;
  };
  const need = (re, what) => {
    const m = find(re);
    if (!m) throw new Error('Este navegador no ofrece ' + what + '.');
    return m[1];
  };
  const video = lines.findIndex((l) => l.startsWith('m=video'));
  const tcc = find(/^a=extmap:(\d+)(?:\/\w+)? \S*transport-wide-cc-extensions-01/, Math.max(video, 0));

  const seen = new Set();
  let cands = [];
  for (const l of lines) {
    if (!l.startsWith('a=candidate:')) continue;
    const p = l.split(' ');           // fundación componente protocolo prioridad dirección puerto typ tipo
    const key = p[4] + ' ' + p[5];
    if (p[1] !== '1' || p[2].toLowerCase() !== 'udp' || p[7] !== 'host' || seen.has(key)) continue;
    seen.add(key);
    cands.push({ addr: p[4], port: Number(p[5]) });
  }
  // IPv4 y nombres mDNS primero; IPv6 solo si no hay otra cosa (ocupa el triple).
  const short = cands.filter((c) => !c.addr.includes(':'));
  cands = (short.length ? short : cands).slice(0, 3);
  if (!cands.length) throw new Error('No se ha encontrado ninguna dirección de red local. ¿Está conectada la wifi?');

  return {
    ufrag: need(/^a=ice-ufrag:(\S+)/, 'credenciales ICE'),
    pwd: need(/^a=ice-pwd:(\S+)/, 'credenciales ICE'),
    fp: hexToBytes(need(/^a=fingerprint:sha-256 (\S+)/i, 'huella SHA-256').replace(/:/g, '')),
    passive: (find(/^a=setup:(\w+)/) || [])[1] === 'passive',
    cands,
    ptAudio: Number(need(/^a=rtpmap:(\d+) opus\/48000/i, 'el códec Opus')),
    ptVideo: Number(need(/^a=rtpmap:(\d+) VP8\/90000/i, 'el códec VP8')),
    tcc: tcc ? Number(tcc[1]) : 0,
    mids: lines.filter((l) => l.startsWith('a=mid:')).map((l) => l.slice(6)),
  };
}

/*
 * Etiqueta de un byte derivada del ufrag del emisor. La respuesta la lleva
 * dentro para que el emisor descarte códigos de un emparejamiento anterior
 * (cada oferta nueva tiene un ufrag distinto).
 */
function pairTag(ufrag) {
  return ((ICE_CHARS.indexOf(ufrag[0]) << 2) | (ICE_CHARS.indexOf(ufrag[1]) >> 4)) & 255;
}

/* type: 'offer' | 'answer'. info: resultado de parseLocalSdp (más `tag` en la respuesta). */
function encodeSignal(type, info) {
  const ice = Array.from(info.ufrag + info.pwd, (ch) => {
    const v = ICE_CHARS.indexOf(ch);
    if (v < 0) throw new Error('Credenciales ICE con caracteres inesperados.');
    return v;
  });
  const bytes = [
    ...(type === 'offer' ? [info.ptAudio, info.ptVideo, info.tcc] : [info.tag]),
    info.ufrag.length, info.pwd.length, ...packBits(ice, 6),
    ...info.fp,
    ...info.cands.flatMap((c) => [...addrToBytes(c.addr), c.port >> 8, c.port & 255]),
  ];
  const letter = type === 'offer' ? 'O' : info.passive ? 'P' : 'A';
  return PREFIX + letter + toBase32(bytes);
}

/* Devuelve los datos del otro extremo si `text` es un código del tipo esperado; si no, null. */
function decodeSignal(text, type) {
  text = (text || '').replace(/\s+/g, '').toUpperCase();
  if (!text.startsWith(PREFIX)) return null;
  const letter = text[PREFIX.length];
  if (type === 'offer' ? letter !== 'O' : letter !== 'A' && letter !== 'P') return null;
  try {
    const bytes = fromBase32(text.slice(PREFIX.length + 1));
    const info = { passive: letter === 'P', cands: [] };
    let pos = 0;
    if (type === 'offer') [info.ptAudio, info.ptVideo, info.tcc] = [bytes[pos++], bytes[pos++], bytes[pos++]];
    else info.tag = bytes[pos++];
    const ufragLen = bytes[pos++], pwdLen = bytes[pos++];
    const iceBytes = Math.ceil((ufragLen + pwdLen) * 6 / 8);
    const ice = unpackBits(bytes.slice(pos, pos + iceBytes), 6, ufragLen + pwdLen).map((v) => ICE_CHARS[v]).join('');
    pos += iceBytes;
    info.ufrag = ice.slice(0, ufragLen);
    info.pwd = ice.slice(ufragLen);
    info.fp = bytes.slice(pos, pos + 32);
    pos += 32;
    while (pos < bytes.length) {
      let addr;
      [addr, pos] = readAddr(bytes, pos);
      info.cands.push({ addr, port: (bytes[pos] << 8) | bytes[pos + 1] });
      pos += 2;
    }
    const ok = pos === bytes.length && info.fp.length === 32 && info.cands.length &&
      info.ufrag.length >= 4 && info.pwd.length >= 22;
    return ok ? info : null;
  } catch (_) {
    return null;
  }
}

/*
 * Reconstruye el SDP remoto a partir de los datos del QR.
 *   remote: credenciales, huella y direcciones del otro extremo.
 *   media:  números de códec, extensión y `mid` del EMISOR (son los que mandan,
 *           porque es su oferta real la que hay que reflejar).
 * Siempre hay dos secciones, audio y vídeo en ese orden, que solo fluyen del
 * emisor al receptor.
 */
function buildRemoteSdp(type, remote, media) {
  const mids = media.mids && media.mids.length === 2 ? media.mids : ['0', '1'];
  const transport = [
    'c=IN IP4 0.0.0.0',
    'a=ice-ufrag:' + remote.ufrag,
    'a=ice-pwd:' + remote.pwd,
    'a=fingerprint:sha-256 ' + remote.fp.map(hex2).join(':').toUpperCase(),
    'a=setup:' + (type === 'offer' ? 'actpass' : remote.passive ? 'passive' : 'active'),
    'a=rtcp-mux',
    type === 'offer' ? 'a=sendonly' : 'a=recvonly',
  ];
  const cands = remote.cands.map((c, i) =>
    `a=candidate:${i + 1} 1 udp ${2113937151 - i} ${c.addr} ${c.port} typ host`);
  const a = media.ptAudio, v = media.ptVideo;
  return [
    'v=0',
    'o=- 1 1 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE ' + mids.join(' '),
    `m=audio 9 UDP/TLS/RTP/SAVPF ${a}`,
    ...transport,
    'a=mid:' + mids[0],
    `a=rtpmap:${a} opus/48000/2`,
    `a=fmtp:${a} minptime=10;useinbandfec=1`,
    ...cands,
    'a=end-of-candidates',
    `m=video 9 UDP/TLS/RTP/SAVPF ${v}`,
    ...transport,
    'a=mid:' + mids[1],
    ...(media.tcc ? [`a=extmap:${media.tcc} http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01`] : []),
    `a=rtpmap:${v} VP8/90000`,
    `a=rtcp-fb:${v} goog-remb`,
    ...(media.tcc ? [`a=rtcp-fb:${v} transport-cc`] : []),
    `a=rtcp-fb:${v} ccm fir`,
    `a=rtcp-fb:${v} nack`,
    `a=rtcp-fb:${v} nack pli`,
    '',
  ].join('\r\n');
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
  // max-bundle: un único puerto para audio y vídeo, y por tanto menos datos en el QR.
  return new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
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

/*
 * Resumen legible del estado de una conexión, para el panel de diagnóstico y
 * para explicar un fallo: qué direcciones tenía cada lado y qué parejas probó.
 */
async function describePeer(pc, local, remote) {
  const list = (info) => info && info.cands.length ? info.cands.map((c) => c.addr + ':' + c.port).join(', ') : '(ninguna)';
  const out = [
    `Conexión: ${pc.connectionState} · ICE: ${pc.iceConnectionState} · señalización: ${pc.signalingState}`,
    'Direcciones propias: ' + list(local),
    'Direcciones del otro móvil: ' + (remote ? list(remote) : '(aún sin código)'),
  ];
  try {
    const stats = await pc.getStats();
    const byId = {};
    stats.forEach((r) => { byId[r.id] = r; });
    const addr = (c) => c ? `${c.address || c.ip || '?'}:${c.port} (${c.candidateType})` : '?';
    stats.forEach((r) => {
      if (r.type === 'transport' && r.dtlsState) out.push('DTLS: ' + r.dtlsState);
      if (r.type !== 'candidate-pair') return;
      out.push(`Pareja ${addr(byId[r.localCandidateId])} → ${addr(byId[r.remoteCandidateId])}: ${r.state}` +
        `${r.nominated ? ', elegida' : ''}, peticiones ${r.requestsSent || 0}/${r.responsesReceived || 0} respondidas, ` +
        `recibidas ${r.requestsReceived || 0}`);
    });
  } catch (_) { /* estadísticas no disponibles */ }
  out.push('Pantalla mantenida encendida: ' + (awake.lock ? 'sí' : 'no' + (awake.error ? ' (' + awake.error + ')' : '')));
  out.push('Navegador: ' + navigator.userAgent);
  return out.join('\n');
}

function failReport(pc, finalText) {
  const who = pc === tx.pc ? 'EMISOR' : 'RECEPTOR';
  return `[${who}] Estado final:\n${finalText}` + (pc.lastPairs ? `\n\nÚltimo intento antes de fallar:\n${pc.lastPairs}` : '');
}

const FAIL_HELP = 'No se ha podido establecer la conexión directa entre los dos móviles. Causas habituales: ' +
  'no están en la misma wifi (o uno usa datos móviles), la wifi es de invitados o aísla los dispositivos, ' +
  'o hay una VPN activa en alguno de ellos.';

/* ───────────────────────── Emisor ───────────────────────── */

const tx = { videoSender: null, stream: null, pc: null, local: null, remote: null, stopScan: null, facing: 'environment', busy: false };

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
  tx.videoSender = null;
  // Para emparejar hace falta la cámara (lee el QR del receptor), aunque se estuviera en solo audio.
  if (!tx.stream.getVideoTracks().length && !await txSetVideo(true)) return;
  $('tx-video').hidden = true;
  $('tx-flip').hidden = false;
  $('tx-pair').hidden = false;
  $('tx-manual').hidden = false;
  $('tx-dim').hidden = true;
  $('tx-tip').hidden = true;
  $('tx-paste').value = '';
  setStatus($('tx-status'), 'Generando código…');

  const pc = tx.pc = newPeer();
  // Audio primero y vídeo después: el orden de las secciones del SDP es fijo.
  for (const track of [...tx.stream.getAudioTracks(), ...tx.stream.getVideoTracks()]) pc.addTrack(track, tx.stream);
  tx.videoSender = pc.getSenders().find((s) => s.track && s.track.kind === 'video') || null;

  let wasConnected = false;
  tx.remote = null;
  pc.onconnectionstatechange = () => {
    if (pc !== tx.pc) return;
    switch (pc.connectionState) {
      case 'connected':
        wasConnected = true;
        $('tx-fail').hidden = true;
        if (tx.stopScan) tx.stopScan();
        $('tx-pair').hidden = true;
        $('tx-manual').hidden = true;
        $('tx-error').hidden = true;
        $('tx-dim').hidden = false;
        $('tx-video').hidden = false;
        $('tx-tip').hidden = false;
        setStatus($('tx-status'), tx.stream.getVideoTracks().length ? 'Emitiendo' : 'Emitiendo solo audio', 'ok');
        break;
      case 'disconnected':
        setStatus($('tx-status'), 'Reconectando…', 'bad');
        break;
      case 'failed':
        // No hay forma de renegociar sin señalización: volvemos a emparejar,
        // dejando a la vista por qué falló el intento anterior.
        $('dim').hidden = true;
        describePeer(pc, tx.local, tx.remote).then((text) => {
          $('tx-fail').textContent = failReport(pc, text);
          $('tx-fail').hidden = false;
          showError($('tx-error'), (wasConnected ? 'Se ha perdido la conexión con el receptor. ' : FAIL_HELP + ' ') +
            'Se ha generado un código nuevo para volver a emparejar.');
          txNewOffer();
        });
        break;
    }
  };

  await pc.setLocalDescription(await pc.createOffer());
  await iceGatheringDone(pc);
  if (pc !== tx.pc) return;

  let code;
  try {
    tx.local = parseLocalSdp(pc.localDescription.sdp);
    code = encodeSignal('offer', tx.local);
  } catch (err) {
    setStatus($('tx-status'), 'Error', 'bad');
    showError($('tx-error'), err);
    return;
  }
  drawQr($('tx-qr'), code);
  $('tx-code').value = code;
  setStatus($('tx-status'), 'Esperando al receptor');

  // La propia cámara que se emite sirve para leer el QR de respuesta.
  tx.stopScan = startScanner($('tx-preview'), txAcceptAnswer);
}

async function txAcceptAnswer(text) {
  const pc = tx.pc;
  if (tx.busy || !pc || pc.signalingState !== 'have-local-offer') return false;
  const answer = decodeSignal(text, 'answer');
  if (!answer) return false;
  if (answer.tag !== pairTag(tx.local.ufrag)) {
    showError($('tx-error'), 'Ese código del receptor es de un intento anterior. En el receptor pulsa «Volver a emparejar» ' +
      '(o sal y vuelve a entrar) y escanea de nuevo el código de este emisor.');
    return false;
  }
  tx.busy = true;
  try {
    await pc.setRemoteDescription({ type: 'answer', sdp: buildRemoteSdp('answer', answer, tx.local) });
    tx.remote = answer;
    setStatus($('tx-status'), 'Conectando…');
    $('tx-error').hidden = true;
    return true;
  } catch (err) {
    showError($('tx-error'), err);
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
    if (tx.videoSender) await tx.videoSender.replaceTrack(fresh);
    $('tx-preview').srcObject = tx.stream;
  } catch (err) {
    showError($('tx-error'), err);
  }
}

/*
 * Modo solo audio: se apaga la cámara de verdad (no se envía una imagen en
 * negro), lo que ahorra batería y ancho de banda. El micrófono sigue emitiendo.
 * Devuelve true si el vídeo quedó en el estado pedido.
 */
async function txSetVideo(on) {
  const current = tx.stream.getVideoTracks()[0];
  try {
    if (!on && current) {
      if (tx.videoSender) await tx.videoSender.replaceTrack(null);
      current.stop();
      tx.stream.removeTrack(current);
    } else if (on && !current) {
      const fresh = (await navigator.mediaDevices.getUserMedia({ video: txVideoConstraints() })).getVideoTracks()[0];
      tx.stream.addTrack(fresh);
      if (tx.videoSender) await tx.videoSender.replaceTrack(fresh);
      $('tx-preview').srcObject = tx.stream;
    }
  } catch (err) {
    showError($('tx-error'), err);
    return false;
  }
  $('tx-preview-box').classList.toggle('off', !on);
  $('tx-flip').hidden = !on;
  $('tx-video').textContent = on ? 'Solo audio (apagar cámara)' : 'Volver a emitir vídeo';
  if (tx.pc && tx.pc.connectionState === 'connected') {
    setStatus($('tx-status'), on ? 'Emitiendo' : 'Emitiendo solo audio', 'ok');
  }
  return true;
}

/* ───────────────────────── Receptor ───────────────────────── */

const rx = {
  pc: null, local: null, remote: null, connected: false, cam: null, stopScan: null, busy: false,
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
  $('rx').classList.remove('live');
  $('rx-noimg').hidden = true;
  rx.frames = -1; rx.still = 0;
  $('rx-lost').hidden = true;
  $('rx-retry').hidden = true;
  $('rx-fail').hidden = true;
  document.body.classList.remove('alarm', 'lost');
}

async function rxAcceptOffer(text) {
  if (rx.busy || rx.pc) return false;
  const offer = decodeSignal(text, 'offer');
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
    await pc.setRemoteDescription({ type: 'offer', sdp: buildRemoteSdp('offer', offer, offer) });
    await pc.setLocalDescription(await pc.createAnswer());
    await iceGatheringDone(pc);

    rx.pc = pc;
    pc.onconnectionstatechange = () => rxOnState(pc);

    if (rx.stopScan) { rx.stopScan(); rx.stopScan = null; }
    stopStream(rx.cam); rx.cam = null;

    rx.local = { ...parseLocalSdp(pc.localDescription.sdp), tag: pairTag(offer.ufrag) };
    rx.remote = offer;
    rx.connected = false;
    const code = encodeSignal('answer', rx.local);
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
      rx.connected = true;
      $('rx').classList.add('live');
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
      describePeer(pc, rx.local, rx.remote).then((text) => {
        if (pc !== rx.pc) return;
        $('rx-fail').textContent = failReport(pc, text);
        $('rx-fail').hidden = false;
      });
      if (!rx.connected) {
        // Nunca llegó a conectar: no es una pérdida, es un emparejamiento fallido.
        setStatus($('rx-status'), 'No se pudo conectar', 'bad');
        $('rx-answer').hidden = true;
        $('rx-manual').hidden = true;
        $('rx-retry').hidden = false;
        showError($('rx-error'), FAIL_HELP);
        break;
      }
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

/*
 * Detecta que han dejado de llegar imágenes (el emisor ha pasado a solo audio)
 * para decirlo en pantalla en vez de dejar congelado el último fotograma.
 */
async function rxWatchVideo() {
  const pc = rx.pc;
  if (!pc || pc.connectionState !== 'connected') return;
  let frames = 0;
  try {
    (await pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'video') frames = r.framesReceived || r.framesDecoded || 0; });
  } catch (_) { return; }
  if (pc !== rx.pc) return;
  rx.still = frames === rx.frames ? (rx.still || 0) + 1 : 0;
  rx.frames = frames;
  $('rx-noimg').hidden = rx.still < 3;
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
    window.RTCPeerConnection;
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
  $('tx-video').onclick = () => txSetVideo(!tx.stream.getVideoTracks().length);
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
  $('rx-retry').onclick = rxBeginPairing;

  // Panel de diagnóstico: se refresca solo mientras está desplegado.
  setInterval(async () => {
    rxWatchVideo();
    for (const [side, id] of [[tx, 'tx'], [rx, 'rx']]) {
      const pc = side.pc;
      if (!pc) continue;
      const text = await describePeer(pc, side.local, side.remote);
      // Al fallar, el navegador descarta las parejas: guardamos la última foto que las tenía.
      if (text.includes('Pareja ')) pc.lastPairs = text;
      if ($(id + '-diag-box').open) $(id + '-diag').textContent = text;
    }
  }, 1000);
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
