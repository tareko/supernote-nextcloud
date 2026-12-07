# Supernote Sync (for Nextcloud)

Let a **Supernote Manta** e-ink tablet treat your Nextcloud instance as its
**Private Cloud**: the tablet syncs its notes to Nextcloud Files instead of the
manufacturer's cloud.

> **Unofficial project.** Not affiliated with, endorsed by, or supported by
> Ratta/Supernote. The sync protocol was independently reverse-engineered for
> interoperability.

## How it works

Two parts:

1. **Nextcloud app** (`app/`, PHP) — admin settings panel (gateway URL,
   service health, device accounts) shown under *Settings → Supernote*.
2. **Companion service** (`service/`, Node.js in Docker) — speaks the
   Supernote Private Cloud protocol to the device and stores everything in
   Nextcloud via WebDAV/APIs. Synced notes land in the storage user's
   **Supernote** folder.

## Requirements

- Nextcloud 28–34, PHP ≥ 8.1
- Docker (for the companion service, see `docker-compose.yml`)
- A reverse proxy terminating HTTPS and forwarding `/supernote-gateway/`
  (see `sn-gateway.conf`) and the socket.io endpoint to the service

## Setup

1. Bring up the stack: `docker compose up -d` (Nextcloud app + `sync` service).
2. As admin, open *Settings → Supernote* and check that the service is healthy.
3. On the Manta: *Settings → Security & Privacy → Private Cloud* → enter the
   gateway URL shown in the admin panel.
4. Create the device account (email + password) the tablet should use; notes
   appear in Nextcloud under `Supernote/<account>/`.

See `PROTOCOL.md` in the repository root for the reverse-engineered protocol
documentation.

## Development

```bash
# PHP app: lint
find app -name '*.php' -exec php -l {} \;

# Service
cd service && npm install && npm run dev

# End-to-end test against a live stack
node e2e_test.py   # see file header for prerequisites
```

## License

AGPL-3.0-or-later. The Supernote protocol documentation in `PROTOCOL.md` is
published for interoperability purposes.
