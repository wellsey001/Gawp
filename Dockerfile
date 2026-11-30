FROM node:22-alpine

# ffprobe now for reading files; ffmpeg will do the transcoding in the next chunk.
RUN apk add --no-cache ffmpeg tzdata

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web

ENV NODE_ENV=production \
    TELLY_DATA=/config \
    TELLY_PORT=8420 \
    TELLY_BROWSE_ROOT=/media

VOLUME ["/config"]
EXPOSE 8420

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:8420/api/health || exit 1

CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
