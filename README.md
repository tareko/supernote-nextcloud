# Supernote ⇄ Nextcloud

Turn a **Nextcloud instance into the "Private Cloud" for a Supernote Manta**
(Kindle-like e-ink notebook by Ratta): the tablet syncs its notes and
annotated PDFs into Nextcloud instead of the vendor's cloud — and you can read
them back **with the handwriting and highlights rendered**, inside Nextcloud.

> **Unofficial.** Not affiliated with, endorsed by, or supported by
> Ratta/Supernote. The device protocol was independently reverse-engineered for
> interoperability; see [`PROTOCOL.md`](PROTOCOL.md).

## Two parts

| Part | Path | What it is |
|---|---|---|
| **Nextcloud app** (`supernote_sync`) | `exapp/supernote-sync/app/` | PHP app: admin + personal settings panels, per-user account linking, and the **file viewer** for `.note` / `.mark` / annotated PDFs |
| **Companion service** | `exapp/supernote-sync/service/` | Node.js container speaking the Supernote Private Cloud protocol (`/api/*`, `/socket.io`), storing everything through Nextcloud WebDAV |

The tablet talks to a **dedicated gateway host** (e.g. `sn.example.org`) whose
`/api` and `/socket.io` paths are proxied to the service; Nextcloud itself keeps
serving the web UI on its own hostname.

## Features

- **Sync**: notes (`.note`), documents (PDF) and their annotation sidecars
  (`.mark`) land in Nextcloud Files
- **Viewer**: the app renders `.note` notebooks (page-by-page, handwriting
  decoded from the Ratta RLE bitmap layers) and overlays **ink + highlights on
  PDFs** (the `.mark` annotations are MuPDF-space rectangles)
- **Per-user mapping**: each NC user links their device account from
  *Personal settings → Supernote Sync*; sync then writes into **their own**
  space. The app mints a filesystem-scoped app token for that user (revocable
  under Settings → Security); nobody's login password is involved
- **Recycle bin / to-do sync**: deleted items are restorable, tasks sync
- **Masked logging**: an access log (method, path, status, timing) that drops
  query strings — signed URLs carry tokens — and redacts credential fields by
  key (`password`, `token`, `sign`, `code`, …) at any nesting depth. `QUIET=1`
  disables it.
- **Digest / summary sync**: keywords, titles, stars and handwritten comments the
  tablet extracts from notes (groups, tags, digest op polling over socket.io)

## Quick start (local test stack)

```bash
cd exapp/supernote-sync
cp ../.env.example .env      # or just: ./init.sh (generates random secrets)
./init.sh                    # brings up Nextcloud + MariaDB + service + gateway
```

Then install the app into Nextcloud:

```bash
docker compose exec -T nc php occ app:enable supernote_sync   # after copying app/ into apps/
```

See [`exapp/supernote-sync/app/README.md`](exapp/supernote-sync/app/README.md)
for app-side setup and the viewer's file-action registration.

## Configuration

Everything is environment driven — **no credentials are baked into the code**:

| Variable | Purpose |
|---|---|
| `JWT_SECRET` | required; signs device session tokens (`openssl rand -hex 32`) |
| `ADMIN_TOKEN` | required; protects the service's `/admin` API (`openssl rand -hex 16`) |
| `CRED_KEY` | required for per-user mapping; AES-256-GCM key for stored app passwords (`openssl rand -hex 32`) |
| `NC_URL`, `NC_USER`, `NC_STORAGE_PASSWORD` | WebDAV endpoint and the shared storage account |
| `PUBLIC_BASE_URL` | device-facing gateway URL (used to build upload/download URLs) |
| `DEFAULT_ACCOUNT_*` | optional; pre-provision one device account at startup |

MIME registration for `.note` / `.mark` lives in
`config/mimetypemapping.json` of the Nextcloud instance (see app README); the
Files app hook is `app/js/files-action.js`.

## Compatibility

- Nextcloud **28–36** (tested through 35)
- PHP ≥ 8.1 · Node ≥ 18
- Supernote Manta, firmware `202407`-era (`SN_FILE_VER_20260016` containers)

## Notes on publishing / privacy

- Device serial numbers and deployment hostnames in `PROTOCOL.md` are
  placeholders.
- `.gitignore` excludes credentials, sqlite state, captured traffic and sample
  note files. Never commit `.env`, `*.db`, or certificate material.
- The protocol's HMAC key (`SIGN_SECRET`) is a constant recovered from the
  vendor client's bytecode; it is required for interoperability and is treated
  as part of the protocol description, not as a deployment secret.

## License

AGPL-3.0-or-later — see [`LICENSE`](LICENSE).
