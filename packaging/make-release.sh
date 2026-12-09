#!/usr/bin/env bash
# Build and sign a release of the mailbox peer, with Node bundled. Run on the machine that holds the release key (any Linux with curl,
# tar, xz, sha256sum and ssh-keygen; no root needed):
#   bash packaging/make-release.sh --key ~/.ssh/anonchat-mailbox-release [--arch x64|arm64]... [--node 24.22.3] [--out dist]
#   bash packaging/make-release.sh --new-key ~/.ssh/anonchat-mailbox-release        (once: makes the key; keep it off servers)
#   --version-suffix S    adds -S to the version (test builds)      --test-broken  a release whose peer won't start (tests the way back)
#   --node-tarball FILE    use this official node-v<ver>-linux-<arch>.tar.xz instead of downloading it (its checksum is still checked
#                          against SHASUMS256.txt when that file sits next to it)
# Writes dist/anonchat-mailbox-peer-<version>-linux-<arch>.tar.gz and .sig. Operators check a first download by hand:
#   ssh-keygen -Y verify -f allowed_signers -I anonchat-mailbox-peer -n anonchat-mailbox-peer -s FILE.sig < FILE
# with the line in the repository's allowed_signers (also on the AnonChat website); later updates are checked by update.sh against
# the installed copy.
set -euo pipefail
SRC=$(cd "$(dirname "$0")/.." && pwd)
NS=anonchat-mailbox-peer
NODE_V=24.22.3; ARCHES=(); KEY=""; OUT=$SRC/dist; NODE_TAR=""; NEWKEY=""; BROKEN=0; VSUFFIX=""
die() { printf 'make-release: %s\n' "$*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY=${2:?}; shift 2 ;; --arch) ARCHES+=("${2:?}"); shift 2 ;; --node) NODE_V=${2:?}; shift 2 ;; --out) OUT=${2:?}; shift 2 ;;
    --node-tarball) NODE_TAR=${2:?}; shift 2 ;; --version-suffix) VSUFFIX=${2:?}; shift 2 ;;
    --test-broken) BROKEN=1; shift ;;          # for testing update.sh's way back: a release whose peer exits at once
    --new-key) NEWKEY=${2:?}; shift 2 ;; -h|--help) awk 'NR>1 && /^#/{sub(/^# ?/,""); print; next} NR>1{exit}' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done
if [ -n "$NEWKEY" ]; then
  [ -e "$NEWKEY" ] && die "$NEWKEY exists"
  ssh-keygen -t ed25519 -C "$NS release key" -f "$NEWKEY"
  echo; echo "Publish this line (the website, the operator guide) as allowed_signers:"; echo "$NS namespaces=\"$NS\" $(cut -d' ' -f1,2 "$NEWKEY.pub")"
  exit 0
fi
[ -n "$KEY" ] && [ -f "$KEY" ] && [ -f "$KEY.pub" ] || die "--key: the private key (and KEY.pub next to it) is needed"
# a public release must be signed with the key in the repository's allowed_signers (test builds, with --version-suffix, may use any key)
if [ -z "$VSUFFIX" ]; then
  [ -f "$SRC/allowed_signers" ] || die "allowed_signers is missing: a public release must be signed with the key in it"
  [ "$(awk '{print $3" "$4}' "$SRC/allowed_signers")" = "$(cut -d' ' -f1,2 "$KEY.pub")" ] \
    || die "--key is not the release key in allowed_signers (a test build needs --version-suffix)"
fi
[ ${#ARCHES[@]} -gt 0 ] || ARCHES=(x64)
[ -z "$NODE_TAR" ] || [ ${#ARCHES[@]} = 1 ] || die "--node-tarball goes with one --arch"
VERSION=$(node -p "require('$SRC/package.json').version" 2>/dev/null || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SRC/package.json")
[ -z "$VSUFFIX" ] || VERSION=$VERSION-$VSUFFIX
DATA_FORMAT=1          # raise when the store's files change in a way an older release can't read (update.sh refuses to go back across it)
EPOCH=$(date -d "$(date -u +%Y-%m-%d)" +%s)
mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd)
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT

for ARCH in "${ARCHES[@]}"; do
  case "$ARCH" in x64|arm64) ;; *) die "--arch must be x64 or arm64" ;; esac
  echo "== Node $NODE_V for linux-$ARCH"
  NT=node-v$NODE_V-linux-$ARCH.tar.xz
  if [ -n "$NODE_TAR" ]; then
    cp "$NODE_TAR" "$WORK/$NT"
    SUMS=$(dirname "$NODE_TAR")/SHASUMS256.txt
    if [ -f "$SUMS" ]; then cp "$SUMS" "$WORK/SHASUMS256.txt"; else echo "note: no SHASUMS256.txt next to $NODE_TAR: its checksum is not checked"; fi
  else
    curl -fsSL -o "$WORK/$NT" "https://nodejs.org/dist/v$NODE_V/$NT"
    curl -fsSL -o "$WORK/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_V/SHASUMS256.txt"
    curl -fsSL -o "$WORK/SHASUMS256.txt.asc" "https://nodejs.org/dist/v$NODE_V/SHASUMS256.txt.asc" || true
    if command -v gpg >/dev/null && [ -f "$WORK/SHASUMS256.txt.asc" ]; then
      gpg --verify "$WORK/SHASUMS256.txt.asc" "$WORK/SHASUMS256.txt" 2>/dev/null && echo "  SHASUMS256.txt: good signature from a Node release key" \
        || echo "note: SHASUMS256.txt's signature was not checked (Node's release keys are not in this keyring); the checksum below is from nodejs.org over HTTPS"
    fi
  fi
  if [ -f "$WORK/SHASUMS256.txt" ]; then (cd "$WORK" && grep " $NT\$" SHASUMS256.txt | sha256sum --quiet -c -) || die "$NT does not match SHASUMS256.txt"; echo "  $NT: checksum ok"; fi

  NAME=$NS-$VERSION; R=$WORK/$ARCH/$NAME
  rm -rf "$WORK/$ARCH"; mkdir -p "$R/node/bin" "$R/packaging"
  tar -xJf "$WORK/$NT" -C "$WORK/$ARCH" "node-v$NODE_V-linux-$ARCH/bin/node" "node-v$NODE_V-linux-$ARCH/LICENSE"
  mv "$WORK/$ARCH/node-v$NODE_V-linux-$ARCH/bin/node" "$R/node/bin/node"; mv "$WORK/$ARCH/node-v$NODE_V-linux-$ARCH/LICENSE" "$R/node/LICENSE"
  rm -rf "$WORK/$ARCH/node-v$NODE_V-linux-$ARCH"
  cp -a "$SRC/bin" "$SRC/lib" "$SRC/test" "$SRC/package.json" "$SRC/README.md" "$SRC/LICENSE" "$R/"
  cp -a "$SRC/packaging/files" "$R/packaging/"
  mkdir -p "$R/tools" && cp "$SRC/tools/make-vectors.mjs" "$R/tools/"          # the vector test imports it
  for f in install.sh update.sh uninstall.sh check.sh; do install -m 0755 "$SRC/packaging/$f" "$R/$f"; done
  [ -f "$SRC/packaging/OPERATOR-GUIDE.md" ] && cp "$SRC/packaging/OPERATOR-GUIDE.md" "$R/"
  [ -f "$SRC/QUICK-GUIDE.md" ] && cp "$SRC/QUICK-GUIDE.md" "$R/"
  [ $BROKEN = 0 ] || sed -i '0,/^import/s//console.error("test-broken release: exits at once"); process.exit(1);\nimport/' "$R/bin/peer.mjs"
  echo "$VERSION" > "$R/VERSION"; echo "$DATA_FORMAT" > "$R/DATA_FORMAT"; echo "$NODE_V" > "$R/node/VERSION"
  echo "$NS namespaces=\"$NS\" $(cut -d' ' -f1,2 "$KEY.pub")" > "$R/allowed_signers"
  find "$R" -type d -exec chmod 0755 {} +; find "$R" -type f ! -perm -u+x -exec chmod 0644 {} +; find "$R" -type f -perm -u+x -exec chmod 0755 {} +
  (cd "$R" && find . -type f ! -name MANIFEST.sha256 | LC_ALL=C sort | sed 's|^\./||' | xargs -d '\n' sha256sum > MANIFEST.sha256)
  F=$OUT/$NAME-linux-$ARCH.tar.gz
  tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@$EPOCH -C "$WORK/$ARCH" -cf - "$NAME" | gzip -9 -n > "$F"
  rm -f "$F.sig"; ssh-keygen -Y sign -q -f "$KEY" -n $NS "$F"
  ssh-keygen -Y verify -f "$R/allowed_signers" -I $NS -n $NS -s "$F.sig" < "$F" >/dev/null || die "the new signature does not verify"
  echo "  $(basename "$F")  $(du -h "$F" | cut -f1)  sha256 $(sha256sum "$F" | cut -d' ' -f1)"
done
echo "Done: $OUT"
