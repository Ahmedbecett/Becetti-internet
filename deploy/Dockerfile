# Becetti Internet — node & gateway image
FROM node:22-alpine

RUN addgroup -S becetti && adduser -S -G becetti becetti
WORKDIR /app

# Only what the runtime needs
COPY package.json package-lock.json* ./
COPY packages ./packages
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

ENV FUNP_LOG=info
ENV NODE_ENV=production

# Data dir for the node identity (mount a volume here)
RUN mkdir -p /data && chown -R becetti:becetti /data /app
USER becetti
VOLUME ["/data"]
WORKDIR /app

# Default: a plain mesh node. Override with:
#   command: ["node", "packages/cli/bin/becetti.mjs", "gateway", "--allowed-hosts", "wikipedia.org,example.com", "--web-port", "8080"]
EXPOSE 46656 46657 8080
CMD ["node", "packages/cli/bin/becetti.mjs", "node", "--data-dir", "/data", "--peers", ""]
