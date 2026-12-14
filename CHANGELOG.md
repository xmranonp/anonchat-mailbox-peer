# Changelog

## 0.2.5 (14 December 2026)
- **A restart stopped the peer for good**, saying its journal was damaged ("the journal in …/data/peer is damaged (the snapshot is
  incomplete)"). Nothing was damaged: 0.2.3 and 0.2.4 wrote a snapshot numbered 0 at a new store's first start and refused it at every
  start after, with or without invites, mailboxes and held messages. Such a snapshot is now accepted (its checksum is still checked)
  and replaced, and none is written before the first entry. **Updating is enough**: the peer starts with everything it held. Don't
  empty the store for this.
- `check.sh`: when the peer isn't running, it says why and where to look, instead of printing Node errors; missing sockets are named
  as missing. `update.sh` also starts a peer that systemd had given up on.

## 0.2.4 (9 December 2026; the first public release)
- A join that fails partway (a disk error) closes the new mailbox's log at once. Before, the file stayed open until garbage
  collection, which newer Node versions treat as an error that stops the process. The same goes for a start-up that refuses damaged
  data.
- Docs: a short operator guide (QUICK-GUIDE.md), downloads from GitHub Releases, and the release key in `allowed_signers`.

## 0.2.3 (22 November 2026)
- A repeat of a drop the peer already holds gets its id even if the mailbox filled up since; before, it was answered `503 full`.
- `status`'s `next` is the last change listed for the asking tokens, not the peer's own counter. The counter counted every
  mailbox's changes, so a sender could watch the whole peer's activity, and a list cut at 1,000 skipped the rest.

## 0.2.0 (19 November 2026)
- The Ubuntu package:
  - signed releases with Node bundled;
  - `install.sh`, `update.sh` (with automatic rollback), `uninstall.sh` and `check.sh`;
  - systemd units that give the peer no network;
  - a separate anon for the hidden service;
  - AppArmor rules;
  - the store on its own disk image;
  - the operator guide.
- Passed on a real server: install, every check, a signed update, an update that was undone, a reboot, and 60 power cuts under load.

## 0.1.x (November 2026)
- The core: the store, every request, the limits, the HPKE seal, the operator tool, the tests, the fuzzers and the soak test.
- Damaged data stops the peer (exit code 3) and leaves every file as it was. Only a torn last line is repaired.
