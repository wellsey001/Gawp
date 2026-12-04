# Debian, so we can use jellyfin-ffmpeg: FFmpeg with NVIDIA (NVENC/NVDEC), Intel and AMD (VA-API, Quick Sync)
# and hardware tone-mapping built in, including the Intel media driver.
FROM node:22-bookworm-slim

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg tzdata; \
    mkdir -p /etc/apt/keyrings; \
    curl -fsSL https://repo.jellyfin.org/jellyfin_team.gpg.key | gpg --dearmor -o /etc/apt/keyrings/jellyfin.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/jellyfin.gpg] https://repo.jellyfin.org/debian bookworm main" > /etc/apt/sources.list.d/jellyfin.list; \
    apt-get update; \
    # Fall back to Debian's own FFmpeg if Jellyfin's isn't published for this architecture.
    apt-get install -y --no-install-recommends jellyfin-ffmpeg7 || apt-get install -y --no-install-recommends ffmpeg; \
    # Figtree (SIL Open Font License), served by Gawp itself so the web app never calls out to Google
    mkdir -p /app/web/fonts; \
    (curl -fsSL -o /app/web/fonts/Figtree.ttf "https://github.com/google/fonts/raw/main/ofl/figtree/Figtree%5Bwght%5D.ttf" \
      && curl -fsSL -o /app/web/fonts/Figtree-OFL.txt "https://github.com/google/fonts/raw/main/ofl/figtree/OFL.txt") \
      || echo "Couldn't fetch Figtree; the web app will use the system font"; \
    apt-get purge -y --auto-remove curl gnupg; \
    rm -rf /var/lib/apt/lists/*; \
    (/usr/lib/jellyfin-ffmpeg/ffmpeg -version || ffmpeg -version) | head -1

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web

ENV NODE_ENV=production \
    GAWP_DATA=/config \
    GAWP_PORT=8420 \
    GAWP_BROWSE_ROOT=/

VOLUME ["/config"]
EXPOSE 8420 7359/udp

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8420/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
