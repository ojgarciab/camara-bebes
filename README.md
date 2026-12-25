# Cámara de bebés

Vigilabebés 100 % web entre dos móviles: uno hace de **emisor** (cámara y micrófono, junto al bebé) y otro de **receptor** (imagen y sonido por el altavoz). El fondo de la pantalla del receptor se enciende en rojo cuando el sonido supera un umbral ajustable.

La imagen y el sonido viajan directamente de un móvil al otro por la red local mediante WebRTC. No hay servidor de señalización, ni STUN, ni TURN, ni cuentas, ni CDN: la aplicación son ficheros estáticos.

## Cómo se usa

1. Conecta los dos móviles a la **misma wifi** y abre la página en ambos.
2. En el móvil del bebé pulsa **Emisor** y acepta los permisos. Aparece un código QR.
3. En el otro pulsa **Receptor** y escanea ese QR. Aparece un segundo QR.
4. Enseña ese segundo QR a la cámara del emisor. En cuanto lo lee, la imagen aparece en el receptor.

Si no puedes escanear (por ejemplo, un receptor sin cámara), cada pantalla tiene un desplegable para copiar y pegar los mismos códigos como texto.

En el emisor, una vez conectado, puedes pasar a **solo audio** (apaga la cámara y sigue emitiendo el micrófono) y volver al vídeo cuando quieras.

En el receptor puedes ajustar el umbral de aviso (la marca blanca del medidor), silenciar el altavoz y pasar a pantalla completa. Si la conexión se pierde, el fondo parpadea en ámbar, el móvil vibra y el receptor intenta reconectar por su cuenta. En horizontal, el medidor y los controles pasan a la derecha del vídeo.

## Aplicación instalable y ajustes

Es una aplicación web instalable: desde la rueda dentada (⚙) → «Instalar aplicación», o desde el menú del navegador («Instalar aplicación» / «Añadir a pantalla de inicio»). Una vez instalada se abre a pantalla completa y funciona sin Internet. Para desinstalarla se usa el sistema (mantener pulsado el icono → «Desinstalar»); una aplicación web no puede desinstalarse a sí misma.

En los ajustes también se elige si el emisor empieza emitiendo vídeo o solo audio, y si se muestra el botón de **pulsar para hablar** al bebé (audio bidireccional: mientras se mantiene pulsado, la voz sale por el altavoz del emisor, y el sonido del bebé se atenúa entre 0 y 18 dB (6 por defecto, configurable) en lugar de cortarse). Junto a la rueda dentada, otro botón alterna entre tema automático, claro y oscuro.

## Limitaciones

- **Misma red local.** Sin STUN/TURN no se atraviesan routers: no funciona con un móvil en la wifi y otro con datos. Tampoco en wifis de invitados que aíslan a los clientes entre sí. Algunos routers aíslan además a los dispositivos wifi entre sí («aislamiento de clientes/AP»): en ese caso el emparejamiento falla y hay que desactivar esa opción o usar el punto de acceso de uno de los móviles.
- **El emisor debe quedarse con la página abierta y la pantalla encendida.** Los navegadores móviles cortan la cámara al bloquear el móvil o cambiar de aplicación. La página mantiene la pantalla activa y ofrece «Apagar pantalla» (fondo negro) para no molestar; conviene dejarlo enchufado.
- **La reconexión automática depende de la página del emisor.** El receptor recuerda el emparejamiento y reconecta solo tras un corte de red, una recarga o el cierre del navegador, hasta que se pulse «Desconectar». Pero si es la página del emisor la que se cierra o se recarga, o el emisor cambia de dirección IP, hay que emparejar de nuevo con los códigos QR.
- No es un dispositivo de seguridad certificado: úsalo como ayuda, no como única supervisión.

## Dónde alojarla

Los navegadores solo dan acceso a la cámara en páginas servidas por **HTTPS** (o `localhost`), así que los ficheros tienen que servirse desde algún sitio con HTTPS. Ese alojamiento solo entrega los ficheros; nunca ve ni retransmite vídeo, audio ni los códigos de emparejamiento. Tras la primera visita un *service worker* guarda la aplicación en caché y se abre también sin Internet.

### GitHub Pages

El flujo `.github/workflows/pages.yml` publica el repositorio tal cual (no hay paso de compilación y todas las rutas son relativas) cada vez que se sube algo a `master`. Requiere tener **Settings → Pages → Source: GitHub Actions**. La aplicación queda en <https://camara-bebe.linaresdigital.com/> (dominio propio configurado en los ajustes de Pages).

Para probar en un ordenador: `python3 -m http.server` y abrir `http://localhost:8000` en dos pestañas.

## Cómo funciona

- `app.js` crea la conexión `RTCPeerConnection` sin `iceServers`.
- El QR no lleva el SDP entero (varios kilobytes), sino solo lo imprescindible: credenciales ICE, huella del certificado DTLS, dirección y puerto locales y, en el caso del emisor, tres números de códec y extensión. Son unos 65-80 bytes en base32, que dan un QR de 33-37 módulos de lado. Cada móvil reconstruye el SDP del otro a partir de una plantilla fija (audio Opus y vídeo VP8, solo de emisor a receptor).
- **Reconexión sin servidor:** mientras hay conexión, el emisor mantiene dos conexiones «en espera» (un puerto abierto con credenciales ya decididas para ambos lados) y le comunica al receptor, por un canal de datos, cómo llamarlas. El receptor guarda esos datos y usa siempre el mismo certificado (en IndexedDB), así que puede volver a entrar sin intercambiar nada. Los detalles están comentados en `app.js`.
- El emisor lee el QR de respuesta con la misma cámara que está emitiendo.
- El receptor mide el nivel RMS del audio recibido con Web Audio y lo compara con el umbral.
- `vendor/` contiene las bibliotecas de QR (generación: qrcode-generator, MIT; lectura cuando el navegador no trae `BarcodeDetector`: jsQR, Apache-2.0).
