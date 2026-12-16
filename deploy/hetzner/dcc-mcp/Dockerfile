FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --chmod=0644 package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# Host files are installed 0640 root; make them readable for the node user.
COPY --chmod=0644 lib.mjs rubric.mjs server.mjs ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
CMD ["node", "server.mjs"]
