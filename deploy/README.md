# Deploying a Becetti Internet node / gateway

## Single node (no Docker)

```bash
npm install
node packages/cli/bin/becetti.mjs node --listen 0.0.0.0:46656 --peers 192.168.1.10:46656
```

## Gateway (shares your *own* internet connection with the mesh)

```bash
node packages/cli/bin/becetti.mjs gateway \
  --listen 0.0.0.0:46656 \
  --allowed-hosts wikipedia.org,example.com \
  --rate-limit 120 \
  --web-port 8080
```

- Put `--allowed-hosts` with the sites you're willing to serve. Leave it empty
  to allow any public host (SSRF protection and rate limits still apply).
- The portal at `:8080` lets you test from a browser; `/proxy?url=...` and the
  `/api/*` endpoints are documented in `packages/cli/src/daemon.mjs`.
- The operator is responsible for their ISP's terms and local law — only share
  a connection you own or are authorised to share (see `docs/research/02-legal-constraints.md`).

## Docker

```bash
docker build -f deploy/Dockerfile -t becetti-node .
docker run -d -p 46656:46656 -p 8080:8080 -v becetti-data:/data \
  becetti-node node packages/cli/bin/becetti.mjs gateway --data-dir /data --allowed-hosts example.com
```

Or the whole demo mesh:

```bash
docker compose -f deploy/docker-compose.yml up --build
```

## Production notes (not implemented yet)
- Run behind a TLS-terminating reverse proxy (`wss://`) if exposing publicly.
- Pin peers with `pinNodeId` (API: `POST /api/peers {address, pinNodeId}`).
- Bound the daemon's local API to 127.0.0.1 (default) or firewall it.
