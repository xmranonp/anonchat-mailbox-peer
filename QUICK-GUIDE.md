# AnonChat mailbox peer: quick guide

A mailbox peer keeps messages for AnonChat users while their app is closed, until they collect them. It runs on a small Ubuntu
server behind an Anyone hidden service. Everything it holds is sealed by the sender's app for the recipient's app: the peer can't
read any message, doesn't know who sent it, and never sees anyone's IP address.

This is the short version. The full operator guide, `OPERATOR-GUIDE.md`, comes with every release (in this repository: `packaging/OPERATOR-GUIDE.md`).

## What you need

- **Server:** Ubuntu 22.04 or 24.04, x86-64 or ARM64, with 1 CPU core and 1 GB of memory.
- **Disk:** the peer's budget (5 GiB by default) + 1 GiB, and 2 GiB that stay free for the system.
- **anon:** Anyone's `anon` package installed. The peer runs its own copy and doesn't touch yours.
- **Network:** no open port. You can block everything except SSH.
- **Clock:** time sync on. `timedatectl` must say `System clock synchronized: yes`.
- **Hosting terms:** check that your provider allows anon. A server shut down without warning loses the messages waiting on it.

## 1. Install

**Download** the latest release for your server from
[GitHub Releases](https://github.com/xmranonp/anonchat-mailbox-peer/releases): a `.tar.gz` and the `.sig` next to it.

```
V=0.2.4; A=x64                     # the version from the Releases page; A=arm64 on ARM
U=https://github.com/xmranonp/anonchat-mailbox-peer/releases/download/v$V
curl -fLO $U/anonchat-mailbox-peer-$V-linux-$A.tar.gz
curl -fLO $U/anonchat-mailbox-peer-$V-linux-$A.tar.gz.sig
```

**Check the signature** before the first install. This is the release key; it is also in this repository's `allowed_signers` and on
the AnonChat website (fingerprint `SHA256:Px2p5n/wiXr/xquQ8QXISEFSzmH1n6F2vdnUratrFts`):

```
echo 'anonchat-mailbox-peer namespaces="anonchat-mailbox-peer" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIueEh42hjZvcN5pZE2Q83LxF3NXwXNNoJ1cnVya4DOZ' > allowed_signers
ssh-keygen -Y verify -f allowed_signers -I anonchat-mailbox-peer -n anonchat-mailbox-peer \
  -s anonchat-mailbox-peer-$V-linux-$A.tar.gz.sig < anonchat-mailbox-peer-$V-linux-$A.tar.gz
```

It must print `Good "anonchat-mailbox-peer" signature`. If it doesn't, don't install. Later updates are checked against this key
by themselves.

**Install and check:**

```
tar -xzf anonchat-mailbox-peer-$V-linux-$A.tar.gz
cd anonchat-mailbox-peer-$V
sudo ./install.sh                  # 5 GiB, 25 mailboxes of 160 MiB; or --budget 10GiB for 50 mailboxes
sudo mailbox-peer check            # no line may say FAIL (WARN right after install is normal)
```

The installer ends with the peer's **address** (`….anyone`). People need it to join. If `check` shows a FAIL, report it with the full
output.

## 2. Give someone a mailbox

```
sudo mailbox-peer invite create    # valid 7 days, works once
```

Send them the peer's address and the invite over a channel you trust: in person, or in an AnonChat chat. In AnonChat they go to
**Settings → Mailbox swarm → Add a peer**, paste both, and press **Join**.

```
sudo mailbox-peer invite list            # invites not used yet
sudo mailbox-peer invite revoke <ID>     # cancel one
sudo mailbox-peer stats                  # mailboxes, space used, last collection
```

A mailbox that nobody collects from for 90 days is deleted by itself.

## 3. Day to day

There's almost nothing to do. The peer cleans up by itself: collected messages are deleted at once, the others after 7 days at
most.

```
sudo mailbox-peer status                 # state and free space
journalctl -u anonchat-mailbox-peer      # its log: counters only, never who or what
```

**Three rules:**
- **Don't restart its anon without a reason** (`anonchat-mailbox-anon`). After an anon restart, clients can take up to an hour to
  reach the peer again. Nothing is lost meanwhile: messages wait in the senders' apps. Reboot at a quiet hour.
- **Keep Ubuntu's automatic security updates on.** The full guide shows how to move them to the night.
- **Don't back up the store.** Messages are gone within 7 days anyway. Back up only the address key, to keep the same address on a
  new server: `sudo tar -C /var/lib/anonchat-mailbox-peer/anon -czf /root/mailbox-address-key.tar.gz service`. Keep that file
  offline and private.

**If it stops working:**
- `systemctl status anonchat-mailbox-peer anonchat-mailbox-anon` shows the state of both services.
- If the peer stopped with exit code 3, its stored data is damaged and it changed nothing. See the full guide, section 8.

## 4. Update

```
sudo mailbox-peer update anonchat-mailbox-peer-<version>-linux-x64.tar.gz     # downloaded with its .sig, as above
```

It checks the signature and runs the new release's self-tests before switching. If the new release doesn't start, it puts the old
one back. Messages and settings are kept.

## What the peer can and can't reveal

If the server is seized, someone can get:
- the sealed messages of the last 7 days that weren't collected yet;
- random pseudonyms and mailbox IDs;
- the exact arrival time of messages still waiting, and for 30 days the hour other messages were collected or expired;
- your invite labels, if you use invite mode (the default, private mode, stores none);
- the address key.

They can't get:
- the content of any message;
- who sent it or who owns a mailbox;
- anyone's IP address.

The peer keeps no request log.

## Remove it

```
sudo /opt/anonchat-mailbox-peer/current/uninstall.sh            # keeps the store, the address and the settings
sudo /opt/anonchat-mailbox-peer/current/uninstall.sh --purge    # deletes everything
```

Tell the people who use it first: their apps move to their other peer, but messages waiting here are lost.

Problems or questions: xmranonp@tuta.io.
