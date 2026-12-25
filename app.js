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

const PREFIX = 'CB5';            // versión del formato de los códigos
const ALARM_HOLD_MS = 2000;      // el fondo sigue resaltado este tiempo tras el último pico
const METER_FLOOR_DB = -60;      // extremo izquierdo del medidor
const DEFAULT_THRESHOLD_DB = -30;

/* ───────────────────────── Ajustes ───────────────────────── */

const SETTINGS_KEY = 'ajustes';
const settings = {
  video: true,    // emisor: emitir vídeo al empezar (si no, pasa a solo audio tras emparejar)
  talk: true,     // receptor: botón de pulsar para hablarle al bebé (audio bidireccional)
  duck: 6,        // receptor: dB que se atenúa el sonido del bebé mientras se le habla (0 a 18)
};
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch (_) { /* valores por defecto */ }

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) { /* modo privado */ }
}

/* Tema: automático (el del sistema), claro u oscuro. Se aplica cuanto antes para evitar un destello. */
const THEME_KEY = 'tema';
const THEMES = {
  auto: { icon: '◐', label: 'Tema: automático' },
  light: { icon: '☀', label: 'Tema: claro' },
  dark: { icon: '☾', label: 'Tema: oscuro' },
};
const systemLight = window.matchMedia('(prefers-color-scheme: light)');
let theme = 'auto';
try { theme = localStorage.getItem(THEME_KEY) || 'auto'; } catch (_) { /* modo privado */ }
if (!THEMES[theme]) theme = 'auto';

function applyTheme() {
  const light = theme === 'light' || (theme === 'auto' && systemLight.matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = light ? '#f3f5f9' : '#10141c';
  for (const b of document.querySelectorAll('[data-theme-btn]')) {
    b.textContent = THEMES[theme].icon;
    b.title = THEMES[theme].label + ' (toca para cambiar)';
    b.setAttribute('aria-label', THEMES[theme].label);
  }
}
applyTheme();
systemLight.addEventListener('change', applyTheme);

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
 *   - y, del emisor, qué números usa para Opus, VP8 y un par de extensiones
 *     (control de congestión e identificación de pista).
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
    midExt: Number((find(/^a=extmap:(\d+)(?:\/\w+)? urn:ietf:params:rtp-hdrext:sdes:mid/) || [0, 0])[1]),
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
    ...(type === 'offer' ? [info.ptAudio, info.ptVideo, info.tcc, info.midExt] : [info.tag]),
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
    if (type === 'offer') [info.ptAudio, info.ptVideo, info.tcc, info.midExt] = [bytes[pos++], bytes[pos++], bytes[pos++], bytes[pos++]];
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
 * Siempre hay tres secciones en este orden: audio (en ambos sentidos, para
 * poder hablarle al bebé), vídeo (solo del emisor al receptor) y un canal de
 * datos de control. `remote.cands` puede
 * estar vacío: la dirección se descubre entonces cuando el otro extremo llama.
 */
function buildRemoteSdp(type, remote, media) {
  const mids = media.mids && media.mids.length === 3 ? media.mids : ['0', '1', '2'];
  const transport = [
    'c=IN IP4 0.0.0.0',
    'a=ice-ufrag:' + remote.ufrag,
    'a=ice-pwd:' + remote.pwd,
    'a=fingerprint:sha-256 ' + remote.fp.map(hex2).join(':').toUpperCase(),
    'a=setup:' + (type === 'offer' ? 'actpass' : remote.passive ? 'passive' : 'active'),
  ];
  const audioRtp = ['a=rtcp-mux', 'a=sendrecv'];
  const videoRtp = ['a=rtcp-mux', type === 'offer' ? 'a=sendonly' : 'a=recvonly'];
  const cands = remote.cands.map((c, i) =>
    `a=candidate:${i + 1} 1 udp ${2113937151 - i} ${c.addr} ${c.port} typ host`);
  const a = media.ptAudio, v = media.ptVideo;
  // Con esta extensión cada paquete dice a qué sección pertenece; sin ella, el audio de vuelta
  // (cuya identidad no se conoce de antemano) llegaría al emisor y se descartaría.
  const midExt = media.midExt ? [`a=extmap:${media.midExt} urn:ietf:params:rtp-hdrext:sdes:mid`] : [];
  return [
    'v=0',
    'o=- 1 1 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE ' + mids.join(' '),
    `m=audio 9 UDP/TLS/RTP/SAVPF ${a}`,
    ...transport,
    ...audioRtp,
    'a=mid:' + mids[0],
    ...midExt,
    `a=rtpmap:${a} opus/48000/2`,
    `a=fmtp:${a} minptime=10;useinbandfec=1`,
    ...cands,
    ...(cands.length ? ['a=end-of-candidates'] : []),
    `m=video 9 UDP/TLS/RTP/SAVPF ${v}`,
    ...transport,
    ...videoRtp,
    'a=mid:' + mids[1],
    ...midExt,
    ...(media.tcc ? [`a=extmap:${media.tcc} http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01`] : []),
    `a=rtpmap:${v} VP8/90000`,
    `a=rtcp-fb:${v} goog-remb`,
    ...(media.tcc ? [`a=rtcp-fb:${v} transport-cc`] : []),
    `a=rtcp-fb:${v} ccm fir`,
    `a=rtcp-fb:${v} nack`,
    `a=rtcp-fb:${v} nack pli`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    ...transport,
    'a=mid:' + mids[2],
    'a=sctp-port:5000',
    'a=max-message-size:262144',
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

function newPeer(certificate) {
  // Sin iceServers: solo candidatos de la red local, ningún servidor externo.
  // max-bundle: un único puerto para todo, y por tanto menos datos en el QR.
  const config = { iceServers: [], bundlePolicy: 'max-bundle' };
  if (certificate) config.certificates = [certificate];
  return new RTCPeerConnection(config);
}

/*
 * Espera a que el navegador conozca sus direcciones locales, que deben ir en
 * el código. Termina cuando la recopilación acaba, o un instante después de la
 * primera dirección (algunos navegadores tardan segundos en dar por terminada
 * la recopilación aunque no vaya a llegar nada más), o al agotar el plazo.
 */
function iceGatheringDone(pc, timeoutMs = 4000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      pc.removeEventListener('icecandidate', first);
      resolve();
    }
    function check() { if (pc.iceGatheringState === 'complete') done(); }
    function first(e) {
      if (!e.candidate) return done();
      pc.removeEventListener('icecandidate', first);
      clearTimeout(timer);
      timer = setTimeout(done, 400);
    }
    pc.addEventListener('icegatheringstatechange', check);
    pc.addEventListener('icecandidate', first);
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
  if (pc === tx.pc) out.push('Reconexión automática: ' + (txArmed().length ? 'preparada en ' + txArmed().map((p) => list(p.info)).join(' y ') : 'no preparada'));
  if (pc === rx.pc) out.push('Reconexión automática: ' + (rx.pairs.length ? 'datos del emisor recordados (' + rx.pairs.map(list).join(' y ') + ')' : 'sin datos'));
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

/* ───────────────────────── Reconexión sin servidor ─────────────────────────
 *
 * Una conexión WebRTC rota no se puede reanudar sin volver a intercambiar
 * datos, y aquí no hay servidor por el que hacerlo. La solución es dejarlo
 * todo acordado de antemano, mientras la conexión aún funciona:
 *
 *  - El emisor prepara una segunda conexión «en espera»: un puerto abierto con
 *    sus propias credenciales, y decide también qué credenciales deberá usar
 *    el receptor. No conoce la dirección del receptor ni la necesita: se queda
 *    escuchando indefinidamente.
 *  - Por un canal de datos de la conexión activa envía al receptor esos datos,
 *    y el receptor los guarda en el almacenamiento del navegador.
 *  - El receptor usa siempre el mismo certificado (guardado en IndexedDB), así
 *    que el emisor ya conoce su huella.
 *
 * Cuando la conexión se pierde —o el receptor recarga la página o cierra el
 * navegador— el receptor crea una conexión nueva con las credenciales
 * acordadas y llama al puerto en espera. Puede intentarlo tantas veces como
 * haga falta. Al conectar, el emisor prepara otra conexión en espera.
 *
 * Límite: todo esto vive en la página del emisor. Si esa página se cierra o
 * se recarga, o el emisor cambia de dirección IP, hay que emparejar de nuevo.
 */

function randomIce(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => ICE_CHARS[b % 62]).join(''); // solo letras y cifras
}

function sendCtl(pc, message) {
  const ch = pc.ctl;
  const send = () => { try { ch.send(JSON.stringify(message)); } catch (_) { /* canal cerrado */ } };
  if (ch.readyState === 'open') send();
  else ch.addEventListener('open', send, { once: true });
}

/* ───────────────────────── Emisor ───────────────────────── */

const tx = {
  stream: null, facing: 'environment', busy: false, stopScan: null,
  pc: null,        // conexión activa, o la que se está emparejando
  local: null, remote: null,
  standbys: [],    // conexiones en espera para que el receptor reconecte
  rxFp: null,      // huella del certificado del receptor emparejado
};

async function startTx() {
  show('tx');
  keepAwake();
  try {
    tx.stream = await navigator.mediaDevices.getUserMedia({ video: txVideoConstraints(), audio: TX_AUDIO });
  } catch (err) {
    setStatus($('tx-status'), 'Sin cámara', 'bad');
    showError($('tx-error'), err);
    return;
  }
  $('tx-preview').srcObject = tx.stream;
  await txNewOffer();
}

// Sin procesado de voz: queremos oír la habitación tal cual, y que el nivel
// no varíe por la ganancia automática.
const TX_AUDIO = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

function txVideoConstraints() {
  return { facingMode: { ideal: tx.facing }, width: { ideal: 1280 }, height: { ideal: 720 } };
}

/* Toda conexión del emisor tiene la misma forma: audio, vídeo y canal de control, en ese orden. */
function txBuildPeer() {
  const pc = newPeer();
  pc.audioSender = pc.addTransceiver(tx.stream.getAudioTracks()[0] || 'audio', { direction: 'sendrecv', streams: [tx.stream] }).sender;
  // El vídeo puede estar apagado (solo audio): la sección existe igualmente.
  pc.videoSender = pc.addTransceiver(tx.stream.getVideoTracks()[0] || 'video', { direction: 'sendonly', streams: [tx.stream] }).sender;
  pc.ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
  return pc;
}

function txPeers() {
  return [tx.pc, ...tx.standbys].filter((pc) => pc && pc.connectionState !== 'closed');
}

function txArmed() {
  return tx.standbys.filter((pc) => pc.info);
}

function txClose(pc) {
  if (!pc) return;
  pc.onconnectionstatechange = null;
  pc.close();
}

/* Emparejamiento manual: genera un código QR nuevo y espera el del receptor. */
async function txNewOffer() {
  if (tx.stopScan) tx.stopScan();
  txClose(tx.pc);
  tx.standbys.forEach(txClose);
  tx.standbys = [];
  tx.pc = tx.remote = null;
  // Para emparejar hace falta la cámara (lee el QR del receptor), aunque se estuviera en solo audio.
  if (!tx.stream.getVideoTracks().length && !await txSetVideo(true)) return;
  txDim(false);
  $('tx-video').hidden = true;
  $('tx-repair').hidden = true;
  $('tx-flip').hidden = false;
  $('tx-pair').hidden = false;
  $('tx-manual').hidden = false;
  $('tx-dim').hidden = true;
  $('tx-tip').hidden = true;
  $('tx-paste').value = '';
  setStatus($('tx-status'), 'Generando código…');

  tx.applyStart = true; // los ajustes de arranque se aplican al conectar tras este emparejamiento
  const pc = tx.pc = txBuildPeer();
  txWatch(pc);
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

/* Reacciona a los cambios de estado de la conexión activa. */
function txWatch(pc) {
  let wasConnected = pc.connectionState === 'connected';
  pc.onconnectionstatechange = () => {
    if (pc !== tx.pc) return;
    switch (pc.connectionState) {
      case 'connected':
        wasConnected = true;
        txOnLive();
        break;
      case 'disconnected':
        setStatus($('tx-status'), 'Reconectando…', 'bad');
        break;
      case 'failed':
        describePeer(pc, tx.local, tx.remote).then((text) => {
          if (pc !== tx.pc) return;
          $('tx-fail').textContent = failReport(pc, text);
          $('tx-fail').hidden = false;
          if (wasConnected && txArmed().length) {
            // El receptor sabe cómo volver: basta con esperarle, sin encender nada en la habitación.
            setStatus($('tx-status'), 'Esperando a que el receptor reconecte', 'bad');
            showError($('tx-error'), 'Se ha perdido la conexión con el receptor. Reconectará solo en cuanto pueda; ' +
              'no hace falta hacer nada en este móvil.');
            $('tx-repair').hidden = false;
            return;
          }
          showError($('tx-error'), (wasConnected ? 'Se ha perdido la conexión con el receptor. ' : FAIL_HELP + ' ') +
            'Se ha generado un código nuevo para volver a emparejar.');
          txNewOffer();
        });
        break;
    }
  };
}

function txOnLive() {
  if (tx.stopScan) tx.stopScan();
  if (tx.remote) tx.rxFp = tx.remote.fp;
  // Lo que llegue por el audio de vuelta (los padres hablando) suena por el altavoz de este móvil.
  const voice = tx.pc.getReceivers().find((r) => r.track && r.track.kind === 'audio');
  if (voice) {
    $('tx-talk').srcObject = new MediaStream([voice.track]);
    $('tx-talk').play().catch(() => {});
  }
  if (tx.applyStart) {
    tx.applyStart = false;
    if (!settings.video) txSetVideo(false);
  }
  $('tx-fail').hidden = true;
  $('tx-pair').hidden = true;
  $('tx-manual').hidden = true;
  $('tx-error').hidden = true;
  $('tx-repair').hidden = true;
  $('tx-dim').hidden = false;
  $('tx-video').hidden = false;
  $('tx-tip').hidden = false;
  setStatus($('tx-status'), tx.stream.getVideoTracks().length ? 'Emitiendo' : 'Emitiendo solo audio', 'ok');
  txAnnounce();
  txArmStandbys();
}

const STANDBYS = 2; // dos, para que siempre quede una lista mientras se repone la que se acaba de usar

/* Le cuenta al receptor, por la conexión activa, qué conexiones en espera puede usar. */
function txAnnounce() {
  if (!tx.pc || tx.pc.connectionState !== 'connected') return;
  sendCtl(tx.pc, { standbys: txArmed().map((pc) => ({ ...pc.info, rx: pc.rxIce })) });
}

function txArmStandbys() {
  while (tx.standbys.length < STANDBYS) txArmStandby();
}

/* Prepara una conexión en espera y le cuenta al receptor cómo llegar a ella. */
async function txArmStandby() {
  const pc = txBuildPeer();
  tx.standbys.push(pc);
  const drop = () => {
    tx.standbys = tx.standbys.filter((p) => p !== pc);
    txClose(pc);
  };
  try {
    await pc.setLocalDescription(await pc.createOffer());
    await iceGatheringDone(pc);
    const info = parseLocalSdp(pc.localDescription.sdp);
    const rxIce = { ufrag: randomIce(4), pwd: randomIce(24) };
    // Respuesta «adivinada»: credenciales que imponemos al receptor, su huella de siempre y ninguna
    // dirección (se descubre cuando llame). Sin direcciones, esta conexión espera sin caducar.
    const answer = { ...rxIce, fp: tx.rxFp, cands: [], passive: false };
    await pc.setRemoteDescription({ type: 'answer', sdp: buildRemoteSdp('answer', answer, info) });
    if (!tx.standbys.includes(pc)) return;
    pc.info = info;
    pc.rxIce = rxIce;
    pc.onconnectionstatechange = () => {
      if (!tx.standbys.includes(pc)) return;
      if (pc.connectionState === 'connected') {
        // El receptor ha vuelto por aquí: esta pasa a ser la conexión activa.
        const old = tx.pc;
        tx.standbys = tx.standbys.filter((p) => p !== pc);
        tx.pc = pc;
        tx.local = info;
        tx.remote = null;
        txClose(old);
        txWatch(pc);
        txOnLive();
      } else if (pc.connectionState === 'failed') {
        // Un intento del receptor se quedó a medias; esta ya no sirve.
        drop();
        if (tx.pc && tx.pc.connectionState === 'connected') { txAnnounce(); txArmStandbys(); }
        else if (!txArmed().length) txNewOffer();
      }
    };
    txAnnounce();
  } catch (err) {
    // Navegador que no admite este truco: se seguirá emparejando a mano.
    drop();
  }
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

/*
 * «Apagar pantalla»: la pantalla debe seguir encendida para que el navegador no
 * detenga la emisión, así que se cubre de negro a pantalla completa, lo que
 * además oculta las barras del navegador y del sistema, que seguirían brillando.
 */
function txDim(on) {
  const dim = $('dim');
  dim.hidden = !on;
  if (on) {
    const full = dim.requestFullscreen || dim.webkitRequestFullscreen;
    if (full) Promise.resolve(full.call(dim, { navigationUI: 'hide' })).catch(() => {});
  } else if (document.fullscreenElement === dim) {
    document.exitFullscreen().catch(() => {});
  } else if (document.webkitFullscreenElement === dim && document.webkitExitFullscreen) {
    document.webkitExitFullscreen();
  }
}

// Si se sale de pantalla completa con el gesto de «atrás», se quita también el fondo negro.
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) $('dim').hidden = true; });

/* Cambia la pista de vídeo (o la quita, con null) en todas las conexiones del emisor. */
async function txReplaceVideo(track) {
  for (const pc of txPeers()) await pc.videoSender.replaceTrack(track);
}

async function txOpenCamera() {
  const fresh = (await navigator.mediaDevices.getUserMedia({ video: txVideoConstraints() })).getVideoTracks()[0];
  tx.stream.addTrack(fresh);
  await txReplaceVideo(fresh);
  $('tx-preview').srcObject = tx.stream;
}

async function txFlipCamera() {
  const old = tx.stream && tx.stream.getVideoTracks()[0];
  if (!old) return;
  tx.facing = tx.facing === 'environment' ? 'user' : 'environment';
  old.stop(); // muchos móviles no permiten abrir dos cámaras a la vez
  tx.stream.removeTrack(old);
  try {
    await txOpenCamera();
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
      await txReplaceVideo(null);
      current.stop();
      tx.stream.removeTrack(current);
    } else if (on && !current) {
      await txOpenCamera();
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

/*
 * Al volver de segundo plano el sistema puede haber cerrado la cámara o el
 * micrófono: se vuelven a abrir y se reenganchan a las conexiones.
 */
async function txReviveMedia() {
  if (!tx.stream) return;
  try {
    const video = tx.stream.getVideoTracks()[0];
    if (video && video.readyState === 'ended') {
      tx.stream.removeTrack(video);
      await txOpenCamera();
    }
    const audio = tx.stream.getAudioTracks()[0];
    if (audio && audio.readyState === 'ended') {
      const fresh = (await navigator.mediaDevices.getUserMedia({ audio: TX_AUDIO })).getAudioTracks()[0];
      tx.stream.removeTrack(audio);
      tx.stream.addTrack(fresh);
      for (const pc of txPeers()) await pc.audioSender.replaceTrack(fresh);
    }
  } catch (err) {
    showError($('tx-error'), err);
  }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') txReviveMedia(); });

/* ───────────────────────── Receptor ───────────────────────── */

const PAIR_KEY = 'emparejamiento';

const rx = {
  pc: null, local: null, remote: null, cam: null, stopScan: null, busy: false,
  connected: false,  // la conexión actual está establecida
  wasLive: false,    // se ha llegado a ver al bebé desde que se abrió esta pantalla
  pairs: [],         // conexiones en espera del emisor a las que se puede llamar (ver «Reconexión sin servidor»)
  attempt: 0, retryTimer: null,
  cert: null, certSaved: false,
  audioCtx: null, meterTimer: null, alarmUntil: 0, threshold: DEFAULT_THRESHOLD_DB,
};

/* Certificado fijo del receptor, guardado en IndexedDB para que sobreviva al cierre del navegador. */
async function rxCertificate() {
  if (rx.cert) return rx.cert;
  const idb = (mode, fn) => new Promise((resolve, reject) => {
    const open = indexedDB.open('camara-bebes', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const t = open.result.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      t.oncomplete = () => resolve(req.result);
      t.onerror = t.onabort = () => reject(t.error);
    };
  });
  try {
    const saved = await idb('readonly', (s) => s.get('cert'));
    if (saved && saved.expires - Date.now() > 7 * 864e5) {
      rx.certSaved = true;
      return (rx.cert = saved);
    }
  } catch (_) { /* sin IndexedDB: certificado solo para esta sesión */ }
  rx.cert = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256', expires: 365 * 864e5 });
  try {
    await idb('readwrite', (s) => s.put(rx.cert, 'cert'));
    rx.certSaved = true;
  } catch (_) { rx.certSaved = false; }
  return rx.cert;
}

function rxRemember(pairs) {
  rx.pairs = pairs;
  // Sin certificado guardado, tras recargar la huella cambiaría y estos datos no servirían.
  if (!rx.certSaved) return;
  try { localStorage.setItem(PAIR_KEY, JSON.stringify(pairs)); } catch (_) { /* modo privado */ }
}

function rxForget() {
  rx.pairs = [];
  try { localStorage.removeItem(PAIR_KEY); } catch (_) { /* modo privado */ }
}

async function startRx() {
  show('rx');
  keepAwake();
  // Dentro de un gesto del usuario queda activo; si no, se activa al primer toque (ver rxPlay).
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC && !rx.audioCtx) rx.audioCtx = new AC();
  if (rx.pairs.length) await rxReconnect();
  else await rxBeginPairing();
}

/* Emparejamiento manual: escanear el código del emisor. */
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

function rxClosePeer() {
  clearTimeout(rx.retryTimer);
  rxTalk(false);
  rxReleaseMic();
  if (rx.pc) { rx.pc.onconnectionstatechange = null; rx.pc.close(); rx.pc = null; }
  clearInterval(rx.meterTimer); rx.meterTimer = null;
  $('rx-video').srcObject = null;
  $('rx-noimg').hidden = true;
  rx.frames = -1; rx.still = 0;
  rx.connected = false;
  document.body.classList.remove('alarm');
}

function rxTeardown() {
  if (rx.stopScan) { rx.stopScan(); rx.stopScan = null; }
  stopStream(rx.cam); rx.cam = null;
  $('rx-cam').srcObject = null;
  rxClosePeer();
  rx.wasLive = false;
  rx.attempt = 0;
  $('rx').classList.remove('live');
  $('rx-lost').hidden = true;
  $('rx-wait').hidden = true;
  $('rx-retry').hidden = true;
  $('rx-fail').hidden = true;
  document.body.classList.remove('lost');
}

/* Conexión nueva del receptor: recibe audio y vídeo, y escucha el canal de control. */
async function rxBuildPeer() {
  const pc = newPeer(await rxCertificate());
  const remote = new MediaStream();
  pc.ontrack = (e) => {
    remote.addTrack(e.track);
    if ($('rx-video').srcObject !== remote) $('rx-video').srcObject = remote;
    if (e.track.kind === 'audio') rxStartMeter(e.track);
  };
  pc.ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
  pc.ctl.onmessage = (e) => {
    let msg = null;
    try { msg = JSON.parse(e.data); } catch (_) { return; }
    if (pc === rx.pc && msg && Array.isArray(msg.standbys)) rxRemember(msg.standbys);
  };
  return pc;
}

/*
 * Deja abierto el camino de vuelta del audio (sin enviar nada todavía), para
 * poder hablarle al bebé más tarde sin renegociar la conexión.
 */
function rxPrepareTalk(pc) {
  const audio = pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio');
  if (!audio) return;
  audio.direction = 'sendrecv';
  pc.talkSender = audio.sender;
}

function rxSetMuted(muted) {
  $('rx-video').muted = muted;
  $('rx-mute').textContent = muted ? 'Activar altavoz' : 'Silenciar altavoz';
}

/*
 * Pulsar para hablar: mientras el botón está pulsado, el micrófono de este móvil
 * se envía al emisor. El sonido del bebé no se corta, pero se atenúa los dB
 * configurados para que la propia voz no vuelva amplificada por el altavoz.
 */
const MIC_IDLE_MS = 30000; // el micrófono se suelta si pasa este tiempo sin hablar

async function rxTalk(on) {
  rx.wantTalk = on;
  const pc = rx.pc;
  const video = $('rx-video');
  if (on) {
    if (!pc || !pc.talkSender || !rx.connected) return;
    clearTimeout(rx.micTimer);
    try {
      // Se abre la primera vez y se conserva un rato, para que las siguientes pulsaciones sean inmediatas.
      if (!rx.mic) rx.mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Si se soltó el botón mientras el navegador pedía permiso, no se llega a emitir.
      if (!rx.wantTalk || pc !== rx.pc) return rxReleaseMicLater();
      await pc.talkSender.replaceTrack(rx.mic.getAudioTracks()[0]);
    } catch (err) {
      rxReleaseMic();
      showError($('rx-error'), err);
      return;
    }
    $('rx-error').hidden = true;
    try { video.volume = 10 ** (-settings.duck / 20); } catch (_) { /* iOS no permite cambiar el volumen */ }
    rx.talking = true;
  } else {
    if (rx.talking) {
      rx.talking = false;
      if (pc && pc.talkSender) pc.talkSender.replaceTrack(null).catch(() => {});
      try { video.volume = 1; } catch (_) { /* ídem */ }
    }
    rxReleaseMicLater();
  }
  $('rx-talk').classList.toggle('on', rx.talking);
  $('rx-talk').textContent = rx.talking ? 'Hablando…' : 'Mantén pulsado para hablar';
}

function rxReleaseMic() {
  clearTimeout(rx.micTimer);
  stopStream(rx.mic);
  rx.mic = null;
}

function rxReleaseMicLater() {
  clearTimeout(rx.micTimer);
  rx.micTimer = setTimeout(rxReleaseMic, MIC_IDLE_MS);
}

async function rxAcceptOffer(text) {
  if (rx.busy || rx.pc) return false;
  const offer = decodeSignal(text, 'offer');
  if (!offer) return false;
  rx.busy = true;
  try {
    const pc = await rxBuildPeer();
    await pc.setRemoteDescription({ type: 'offer', sdp: buildRemoteSdp('offer', offer, offer) });
    rxPrepareTalk(pc);
    await pc.setLocalDescription(await pc.createAnswer());
    await iceGatheringDone(pc);

    rxForget(); // emparejamiento nuevo: lo recordado del anterior ya no vale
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

/*
 * Llama a la conexión en espera del emisor con los datos recordados. Se repite
 * sola (ver rxOnState) hasta conectar o hasta que el usuario pulse «Desconectar».
 */
const ATTEMPT_MS = 10000; // si en este tiempo no conecta, se prueba con la siguiente conexión en espera

async function rxReconnect() {
  if (!rx.pairs.length) return rxBeginPairing();
  const pairs = rx.pairs;
  const pair = pairs[rx.attempt % pairs.length];
  if (rx.stopScan) { rx.stopScan(); rx.stopScan = null; }
  stopStream(rx.cam); rx.cam = null;
  rxClosePeer();
  rx.attempt++;
  $('rx-scan').hidden = true;
  $('rx-answer').hidden = true;
  $('rx-manual').hidden = true;
  $('rx-retry').hidden = true;
  $('rx-error').hidden = true;
  $('rx-wait').hidden = rx.wasLive; // si ya se estaba viendo, el aviso va sobre el vídeo
  $('rx-wait-info').textContent = 'Intento ' + rx.attempt;
  setStatus($('rx-status'), 'Reconectando…', 'bad');
  try {
    const pc = await rxBuildPeer();
    await pc.setRemoteDescription({ type: 'offer', sdp: buildRemoteSdp('offer', pair, pair) });
    rxPrepareTalk(pc);
    const answer = await pc.createAnswer();
    // El emisor espera exactamente estas credenciales: se las imponemos a nuestra respuesta.
    const sdp = answer.sdp
      .replace(/^a=ice-ufrag:.*$/gm, 'a=ice-ufrag:' + pair.rx.ufrag)
      .replace(/^a=ice-pwd:.*$/gm, 'a=ice-pwd:' + pair.rx.pwd);
    await pc.setLocalDescription({ type: 'answer', sdp });
    if (rx.pairs !== pairs && !rx.pairs.includes(pair)) { pc.close(); return; }
    rx.pc = pc;
    rx.retryTimer = setTimeout(() => { if (pc === rx.pc && !rx.connected) rxReconnect(); }, ATTEMPT_MS);
    rx.local = null;
    rx.remote = pair;
    pc.onconnectionstatechange = () => rxOnState(pc);
    rxOnState(pc);
    // Nuestras direcciones solo hacen falta para el diagnóstico: el emisor las descubre al recibir la llamada.
    iceGatheringDone(pc).then(() => {
      try { if (pc === rx.pc) rx.local = parseLocalSdp(pc.localDescription.sdp); } catch (_) { /* sin red por ahora */ }
    });
  } catch (err) {
    // Puede ser pasajero (sin red al arrancar) o definitivo (navegador que no deja fijar las
    // credenciales). No se olvida el emparejamiento: se sigue intentando y se explica el motivo.
    if (!rx.pairs.includes(pair)) return;
    $('rx-wait').hidden = false;
    $('rx-wait-info').textContent = 'Intento ' + rx.attempt + ' fallido: ' + (err.message || err);
    rx.retryTimer = setTimeout(rxReconnect, 3000);
  }
}

function rxOnState(pc) {
  if (pc !== rx.pc) return;
  switch (pc.connectionState) {
    case 'connected':
      rx.connected = true;
      $('rx-talk').hidden = !settings.talk;
      rx.wasLive = true;
      rx.attempt = 0;
      clearTimeout(rx.retryTimer);
      // La conexión en espera por la que hemos entrado ya está gastada: se descarta de inmediato,
      // por si la página se cierra antes de que el emisor mande la lista actualizada.
      if (rx.pairs.includes(rx.remote)) rxRemember(rx.pairs.filter((p) => p !== rx.remote));
      $('rx').classList.add('live');
      $('rx-answer').hidden = true;
      $('rx-manual').hidden = true;
      $('rx-wait').hidden = true;
      $('rx-fail').hidden = true;
      $('rx-error').hidden = true;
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
      if (rx.pairs.length) {
        if (rx.wasLive) {
          // Un vigilabebés mudo sin avisar sería peligroso: la pérdida se ve y se nota.
          $('rx-lost').hidden = false;
          document.body.classList.remove('alarm');
          document.body.classList.add('lost');
          if (rx.connected && navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]);
        }
        rx.connected = false;
        setStatus($('rx-status'), 'Reconectando…', 'bad');
        clearTimeout(rx.retryTimer);
        rx.retryTimer = setTimeout(rxReconnect, 1000);
        break;
      }
      if (!rx.wasLive) {
        // Nunca llegó a conectar: no es una pérdida, es un emparejamiento fallido.
        setStatus($('rx-status'), 'No se pudo conectar', 'bad');
        $('rx-answer').hidden = true;
        $('rx-manual').hidden = true;
        $('rx-retry').hidden = false;
        showError($('rx-error'), FAIL_HELP);
        break;
      }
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

/* ───────────────────────── Ajustes e instalación ───────────────────────── */

let installPrompt = null; // evento con el que el navegador permite ofrecer la instalación

function isInstalled() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function refreshInstallUi() {
  const state = $('app-state');
  $('app-install').hidden = !installPrompt;
  if (isInstalled()) {
    state.textContent = 'Estás usando la aplicación instalada.';
  } else if (installPrompt) {
    state.textContent = 'Puedes instalarla para abrirla desde su icono, a pantalla completa y sin barra del navegador.';
  } else {
    state.textContent = 'Si ya está instalada, ábrela desde su icono. Si no, y este navegador no muestra el botón de instalar, ' +
      'usa su menú: «Instalar aplicación» o «Añadir a pantalla de inicio».';
  }
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // la instalación se ofrece desde Ajustes, no con el aviso automático
  installPrompt = e;
  refreshInstallUi();
});
window.addEventListener('appinstalled', () => { installPrompt = null; refreshInstallUi(); });

async function resetApp() {
  if (!confirm('Se olvidarán el emparejamiento y los ajustes, y se cortará la conexión en curso. ¿Continuar?')) return;
  try { localStorage.clear(); sessionStorage.clear(); } catch (_) { /* modo privado */ }
  try { indexedDB.deleteDatabase('camara-bebes'); } catch (_) { /* sin IndexedDB */ }
  try {
    for (const key of await caches.keys()) await caches.delete(key);
    for (const reg of await navigator.serviceWorker.getRegistrations()) await reg.unregister();
  } catch (_) { /* sin service worker */ }
  location.reload();
}

function initSettings() {
  const dialog = $('settings');
  for (const b of document.querySelectorAll('[data-settings]')) {
    b.onclick = () => { refreshInstallUi(); dialog.showModal(); };
  }
  for (const key of ['video', 'talk']) {
    const box = $('opt-' + key);
    box.checked = settings[key];
    box.onchange = () => {
      settings[key] = box.checked;
      saveSettings();
      if (key === 'talk') {
        if (!box.checked) rxTalk(false);
        $('rx-talk').hidden = !box.checked || !rx.wasLive;
      }
    };
  }
  const duck = $('opt-duck');
  const showDuck = () => { $('opt-duck-out').textContent = settings.duck ? '−' + settings.duck + ' dB' : '0 dB (sin atenuar)'; };
  settings.duck = Number.isFinite(Number(settings.duck)) ? Math.min(18, Math.max(0, Number(settings.duck))) : 6;
  duck.value = settings.duck;
  showDuck();
  duck.oninput = () => {
    settings.duck = Number(duck.value);
    saveSettings();
    showDuck();
  };

  $('app-install').onclick = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    refreshInstallUi();
  };
  $('app-reset').onclick = resetApp;

  for (const b of document.querySelectorAll('[data-theme-btn]')) {
    b.onclick = () => {
      const order = Object.keys(THEMES);
      theme = order[(order.indexOf(theme) + 1) % order.length];
      try { localStorage.setItem(THEME_KEY, theme); } catch (_) { /* modo privado */ }
      applyTheme();
    };
  }
}

function init() {
  initSettings();
  const supported = window.isSecureContext && navigator.mediaDevices &&
    window.RTCPeerConnection;
  if (!supported) {
    showError($('home-error'), window.isSecureContext
      ? 'Este navegador es demasiado antiguo para esta aplicación. Actualízalo o prueba con Chrome, Safari o Firefox recientes.'
      : 'El navegador solo permite usar la cámara en páginas servidas por HTTPS. Abre esta página desde una dirección https://');
    $('btn-tx').disabled = $('btn-rx').disabled = true;
    return;
  }

  try { rx.pairs = JSON.parse(localStorage.getItem(PAIR_KEY) || '[]'); } catch (_) { rx.pairs = []; }
  if (!Array.isArray(rx.pairs)) rx.pairs = [];
  let leftOnPurpose = false;
  try { leftOnPurpose = sessionStorage.getItem('salir') === '1'; sessionStorage.removeItem('salir'); } catch (_) { /* modo privado */ }

  $('btn-tx').onclick = startTx;
  $('btn-rx').onclick = startRx;
  if (rx.pairs.length) $('btn-rx-hint').textContent = 'Reanuda la conexión con el último emisor emparejado.';
  for (const b of document.querySelectorAll('[data-back]')) {
    b.onclick = () => {
      // «Salir» vuelve al inicio sin reanudar sola la recepción (pero sin olvidar el emparejamiento).
      try { sessionStorage.setItem('salir', '1'); } catch (_) { /* modo privado */ }
      location.reload();
    };
  }

  $('tx-flip').onclick = txFlipCamera;
  $('tx-video').onclick = () => txSetVideo(!tx.stream.getVideoTracks().length);
  $('tx-dim').onclick = () => txDim(true);
  $('dim').onclick = () => txDim(false);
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
  const disconnect = () => { rxForget(); rxBeginPairing(); };
  $('rx-repair').onclick = disconnect;
  $('rx-forget').onclick = disconnect;
  $('rx-disc').onclick = disconnect;
  $('rx-retry').onclick = rxBeginPairing;
  $('tx-repair').onclick = txNewOffer;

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
  $('rx-mute').onclick = () => rxSetMuted(!$('rx-video').muted);
  // Pulsar para hablar: se habla solo mientras el dedo (o el ratón, o la barra espaciadora) sigue en el botón.
  const talkBtn = $('rx-talk');
  talkBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { talkBtn.setPointerCapture(e.pointerId); } catch (_) { /* puntero ya liberado */ }
    rxTalk(true);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) talkBtn.addEventListener(type, () => rxTalk(false));
  talkBtn.addEventListener('contextmenu', (e) => e.preventDefault()); // la pulsación larga no debe abrir un menú
  talkBtn.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) rxTalk(true); });
  talkBtn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') rxTalk(false); });
  window.addEventListener('blur', () => rxTalk(false));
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

  // Si se cerró el navegador o se recargó por error, el receptor retoma solo donde estaba.
  if (rx.pairs.length && !leftOnPurpose) startRx();

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
