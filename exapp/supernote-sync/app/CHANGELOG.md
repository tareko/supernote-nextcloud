# Changelog
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## 1.0.0 – 2026-09-22
### Added
- Initial release: Supernote Manta Private Cloud protocol server backed by Nextcloud storage.
- Companion Node.js service (`service/`) implementing the device sync protocol (login, file sync, push notifications).
- Admin settings panel showing gateway URL, service health, and provisioned device accounts.
- Synced notes appear in the storage user's "Supernote" folder in Nextcloud Files.

### Security
- Admin settings endpoints (`GET/POST /apps/supernote_sync/settings`) are restricted to members of the admin group.
