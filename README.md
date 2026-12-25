# Cámara de bebés

Vigilabebés 100 % web entre dos móviles: uno hace de **emisor** (cámara y micrófono, junto al bebé) y otro de **receptor** (imagen y sonido por el altavoz). El fondo de la pantalla del receptor se enciende en rojo cuando el sonido supera un umbral ajustable.

La imagen y el sonido viajan directamente de un móvil al otro por la red local mediante WebRTC. No hay servidor de señalización, ni STUN, ni TURN, ni cuentas, ni CDN: la aplicación son ficheros estáticos.

## Cómo se usa

1. Conecta los dos móviles a la **misma wifi** y abre la página en ambos.
2. En el móvil del bebé pulsa **Emisor** y acepta los permisos. Aparece un código QR.
3. En el otro pulsa **Receptor** y escanea ese QR. Aparece un segundo QR.
4. Enseña ese segundo QR a la cámara del emisor. En cuanto lo lee, la imagen aparece en el receptor.

Si no puedes escanear (por ejemplo, un receptor sin cámara), cada pantalla tiene un desplegable para copiar y pegar los mismos códigos como texto.

En el receptor puedes ajustar el umbral de aviso (la marca blanca del medidor), silenciar el altavoz y pasar a pantalla completa. Si la conexión se pierde, el fondo parpadea en ámbar y el móvil vibra; hay que volver a emparejar.

## Limitaciones

- **Misma red local.** Sin STUN/TURN no se atraviesan routers: no funciona con un móvil en la wifi y otro con datos. Tampoco en wifis de invitados que aíslan a los clientes entre sí.
- **El emisor debe quedarse con la página abierta y la pantalla encendida.** Los navegadores móviles cortan la cámara al bloquear el móvil o cambiar de aplicación. La página mantiene la pantalla activa y ofrece «Apagar pantalla» (fondo negro) para no molestar; conviene dejarlo enchufado.
- **Hay que emparejar de nuevo** tras cualquier corte, porque no existe un servidor que restablezca la conexión.
- No es un dispositivo de seguridad certificado: úsalo como ayuda, no como única supervisión.

## Dónde alojarla

Los navegadores solo dan acceso a la cámara en páginas servidas por **HTTPS** (o `localhost`), así que los ficheros tienen que servirse desde algún sitio con HTTPS: GitHub Pages, o cualquier servidor estático de tu propia red. Ese alojamiento solo entrega los ficheros; nunca ve ni retransmite vídeo, audio ni los códigos de emparejamiento. Tras la primera visita un *service worker* guarda la aplicación en caché y se abre también sin Internet.

Para probar en un ordenador: `python3 -m http.server` y abrir `http://localhost:8000` en dos pestañas.

## Cómo funciona

- `app.js` crea la conexión `RTCPeerConnection` sin `iceServers`. La oferta y la respuesta SDP (con los candidatos ICE locales ya incluidos) se recortan, se comprimen con `CompressionStream` y se codifican en base32 dentro de un QR.
- El emisor lee el QR de respuesta con la misma cámara que está emitiendo.
- El receptor mide el nivel RMS del audio recibido con Web Audio y lo compara con el umbral.
- `vendor/` contiene las bibliotecas de QR (generación: qrcode-generator, MIT; lectura cuando el navegador no trae `BarcodeDetector`: jsQR, Apache-2.0).
