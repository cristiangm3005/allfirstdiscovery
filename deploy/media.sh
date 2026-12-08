#!/usr/bin/env sh
# Descarga el video del halcón y genera el poster que muestra /acceso mientras carga.
# Uso (desde la raíz del repo, con ffmpeg instalado):  sh deploy/media.sh
# Después: git add public/media && git commit -m "Video y poster de /acceso" && git push
set -e
SRC="https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260813_052122_e77a27e6-17f1-4794-889b-3ceaa0e9e8cb.mp4"
mkdir -p public/media
curl -fL "$SRC" -o public/media/falcon.mp4
# Primer fotograma → webp liviano (calidad 72, 1200 px de ancho máximo).
ffmpeg -y -loglevel error -i public/media/falcon.mp4 -frames:v 1 -vf "scale='min(1200,iw)':-2" -c:v libwebp -quality 72 public/media/falcon-poster.webp
ls -lh public/media
