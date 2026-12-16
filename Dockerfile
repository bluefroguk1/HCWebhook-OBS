FROM node:22-alpine
ENV NODE_ENV=production DATA_DIR=/data PORT=8090
WORKDIR /app
COPY server.js ./
COPY public ./public
# /data holds your overlays, the received readings and the webhook secret
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME /data
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD wget -qO- http://127.0.0.1:8090/healthz || exit 1
CMD ["node", "server.js"]
