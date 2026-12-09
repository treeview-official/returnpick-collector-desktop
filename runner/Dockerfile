FROM mcr.microsoft.com/playwright:v1.65.2-noble
WORKDIR /app
COPY runner/package*.json ./runner/
RUN npm ci --prefix runner --ignore-scripts --omit=dev && mkdir /data && chown pwuser:pwuser /data
COPY src/engine ./src/engine
COPY src/storage.mjs src/sync.mjs src/page-helpers.mjs ./src/
COPY runner/*.mjs ./runner/
USER pwuser
ENV RP_DATA=/data
ENTRYPOINT ["flock", "-n", "-F", "/data/collector.lock", "node", "runner/service.mjs"]
CMD ["--watch"]
