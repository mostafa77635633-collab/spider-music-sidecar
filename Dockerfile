# Music sidecar for @Spider1rbot: Node + yt-dlp + ffmpeg.
# Everything is fetched at build time so the repo carries only source.
FROM node:22-slim

ENV APP_DIR=/app \
    DATA_DIR=/data \
    PORT=8080 \
    TZ=Africa/Cairo

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*

# yt-dlp seed binary. The supervisor keeps the live copy in /data so an update
# can be rolled back with a file copy.
RUN mkdir -p /opt/yt-dlp \
 && curl -fsSL -o /opt/yt-dlp/yt-dlp \
    https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
 && chmod +x /opt/yt-dlp/yt-dlp

# YouTube helpers: PO-token provider, its yt-dlp plugin, a JS runtime, and a
# userspace WARP client (no TUN, no NET_ADMIN, works unprivileged).
RUN mkdir -p /app/yt_fix/warp /app/yt_fix/plugin \
 && curl -fsSL -o /app/yt_fix/bgutil-pot \
    https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-pot-linux-x86_64 \
 && curl -fsSL -o /tmp/pot.zip \
    https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-ytdlp-pot-provider-rs.zip \
 && unzip -q /tmp/pot.zip -d /app/yt_fix/plugin \
 && curl -fsSL -o /app/yt_fix/qjs \
    https://github.com/quickjs-ng/quickjs/releases/latest/download/qjs-linux-x86_64 \
 && curl -fsSL -o /app/yt_fix/warp/wgcf \
    https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_amd64 \
 && curl -fsSL -o /tmp/wp.tgz \
    https://github.com/pufferffish/wireproxy/releases/latest/download/wireproxy_linux_amd64.tar.gz \
 && tar -xzf /tmp/wp.tgz -C /app/yt_fix/warp wireproxy \
 && chmod +x /app/yt_fix/bgutil-pot /app/yt_fix/qjs /app/yt_fix/warp/wgcf /app/yt_fix/warp/wireproxy \
 && rm -f /tmp/pot.zip /tmp/wp.tgz

WORKDIR /app
COPY server.js supervisor.js /app/
RUN mkdir -p /data /tmp/music

EXPOSE 8080
CMD ["node", "/app/supervisor.js"]
