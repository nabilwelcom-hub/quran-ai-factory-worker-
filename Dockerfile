FROM oven/bun:1.2.5-alpine
USER root
RUN apk add --no-cache ffmpeg font-dejavu
WORKDIR /app
COPY package.json ./
RUN bun install --production
COPY src ./src
ENV NODE_ENV=production
EXPOSE 8080
CMD ["bun", "run", "src/worker.ts"]
