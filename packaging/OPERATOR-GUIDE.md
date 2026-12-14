# Running an AnonChat mailbox peer: operator guide

A mailbox peer holds messages for people who are offline, until their app collects them. It runs on a small Ubuntu server behind an
Anyone hidden service. It never sees a message's content or who sent it: everything it holds is sealed by the sender's app for the
recipient's app.

This guide is installed with the peer as `/opt/anonchat-mailbox-peer/current/OPERATOR-GUIDE.md`.

Contents: 1 Before you start · 2 Installing · 3 Invites and mailboxes · 4 Day to day · 5 Restarts and outages · 6 Automatic upgrades ·
7 Updating the peer · 8 The journal is damaged · 9 An update that did not start · 10 More space · 11 Backups · 12 What the peer knows,
and what a takedown can obtain · 13 Next to a relay · 14 A transparency notice · 15 Removing the peer · 16 Files and commands

---

## 1. Before you start

**What you need**
- Ubuntu 22.04 or 24.04 (other systemd distributions may work but are not tested), x86-64 or ARM64.
- 1 CPU core and 1 GB of memory are enough. The peer uses about 60 to 120 MB, its anon about as much again.
- Disk: the budget you choose (5 GiB by default), plus 1 GiB, plus 2 GiB that must stay free for the system.
- Anyone's `anon` package installed (it provides `/usr/bin/anon`). The peer runs its own copy of anon, separate from any anon you
  already run; it does not use or change `/etc/anon/anonrc`.
- No open port. The peer is reached only through its hidden service; you can block every incoming port except your SSH.
- A correct clock: keep the system's time sync on (`timedatectl` should say `System clock synchronized: yes`). Messages expire by the
  hour, and a clock that is far off makes them expire too early or too late.

**Check your hosting terms.** Some providers forbid running anon or hidden services, even ones that are not relays. Read the terms
first: a peer that is shut down without warning takes its held messages with it (the senders' apps fall back to another peer or to
direct delivery, but the owners lose what was waiting).

**Private or invite mode.** Set in `/etc/anonchat-mailbox-peer/peer.conf` (`mode=`):
- `private` (the default): for yourself and people you know. Invites carry no labels, so the peer stores nothing about who a mailbox
  belongs to.
- `invite`: you can label each invite ("for Ana") so you know whose mailbox is whose. The label is stored on the peer, so a seized
  disk shows it too. Use labels only if you need them.

Both modes need an invite to open a mailbox. Nobody can open one without you.

## 2. Installing

**Download it.** Releases are on [GitHub](https://github.com/xmranonp/anonchat-mailbox-peer/releases): for each version, a
`.tar.gz` file for x64 and one for ARM64, each with a `.sig` file next to it.

```
V=0.2.5; A=x64                     # the version from the Releases page; A=arm64 on ARM
U=https://github.com/xmranonp/anonchat-mailbox-peer/releases/download/v$V
curl -fLO $U/anonchat-mailbox-peer-$V-linux-$A.tar.gz
curl -fLO $U/anonchat-mailbox-peer-$V-linux-$A.tar.gz.sig
```

**Check the release first.** Before the first install, check the signature against the release key. The key is in the repository's
`allowed_signers` and on the AnonChat website; its fingerprint is `SHA256:Px2p5n/wiXr/xquQ8QXISEFSzmH1n6F2vdnUratrFts`.

```
echo 'anonchat-mailbox-peer namespaces="anonchat-mailbox-peer" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIueEh42hjZvcN5pZE2Q83LxF3NXwXNNoJ1cnVya4DOZ' > allowed_signers
ssh-keygen -Y verify -f allowed_signers -I anonchat-mailbox-peer -n anonchat-mailbox-peer \
  -s anonchat-mailbox-peer-$V-linux-$A.tar.gz.sig < anonchat-mailbox-peer-$V-linux-$A.tar.gz
```

It must print `Good "anonchat-mailbox-peer" signature`. If it doesn't, don't install it. After the install, updates are checked
against this key automatically.

**Install:**

```
tar -xzf anonchat-mailbox-peer-$V-linux-$A.tar.gz
cd anonchat-mailbox-peer-$V
sudo ./install.sh                         # 5 GiB budget, 25 mailboxes of 160 MiB, private mode
sudo ./install.sh --budget 10GiB          # or another budget; the mailboxes follow (5 per GiB: 50 here)
sudo ./install.sh --mode invite           # labelled invites
```

Other options: `--mailboxes N`, `--quota 160MiB`, `--no-image` (keep the store in a plain folder; then a full store can fill the
system disk, so only do this if the disk is the peer's alone), `--no-apparmor`. The installer shows what it will do and asks first. It
ends with the peer's address and the result of its self-tests.

Then:

```
sudo mailbox-peer check
```

Every line should say `PASS`. A `FAIL` means something is wrong with the install: please report it with the full output.

**What the sizes mean.** 80 % of the budget is for messages, the rest for records and uploads in progress. Each mailbox may hold
up to its quota of uncollected messages (160 MiB is about 75 photos or 20,000 texts), and each contact at most half of that. The peer
refuses to start if mailboxes × quota doesn't fit in 80 % of the budget. When a mailbox or the peer is full, nothing is lost: the
sender's app tries the owner's other peer, then sends directly when the owner is online.

## 3. Invites and mailboxes

```
sudo mailbox-peer invite create                       # valid 7 days
sudo mailbox-peer invite create --days 2 --label Ana  # a label only in invite mode
sudo mailbox-peer invite list
sudo mailbox-peer invite revoke 3b84fbbf              # the ID from the list (at least 4 characters)
```

An invite works **once**, for one person. Give it to them over a channel you trust (in person, or in an AnonChat chat), together
with the peer's address. Anyone who has an unused invite can open a mailbox with it, so revoke invites you no longer need.

```
sudo mailbox-peer stats                    # each mailbox: the first 8 characters of its ID, held messages, space, last collection
sudo mailbox-peer mailbox delete 738787b9  # says what would go; add --yes to really delete it
```

Deleting a mailbox deletes the messages waiting in it, and it can't be undone. The owner's app will see that the mailbox is gone and
the owner can join again with a new invite. Mailboxes that nobody collects from for 90 days are deleted by the peer itself (the
owner's app warns at 60).

## 4. Day to day

There is little to do. The peer cleans up expired messages and old records by itself, every minute.

```
sudo mailbox-peer status                   # mode, mailboxes, held messages, free space and free file slots, counters since start
sudo mailbox-peer check                    # the full check (about 15 seconds)
journalctl -u anonchat-mailbox-peer        # the peer's log: counters and start-up lines only
journalctl -u anonchat-mailbox-anon        # its anon's log
```

The peer's log never contains tokens, mailbox IDs or message IDs, and the peer keeps no request log. Please keep it that way: don't
add logging in front of it.

**Watch it from outside.** The checks on the machine can't see whether clients reach the peer through the network. If you run anon
on another computer (a SOCKS port, usually 127.0.0.1:9050), this asks the peer's `hello` through the network:

```
curl -s --max-time 120 --socks5-hostname 127.0.0.1:9050 http://<address>.anyone/swarm/v1/hello
```

It answers with a short JSON line (`"versions"`). Run it every 15 minutes from a timer or cron and send yourself a note when it fails
twice in a row. On the peer's own machine, `sudo mailbox-peer check --socks 127.0.0.1:9050` does the same if another anon with a
SOCKS port runs there. A single failure means little (a new route can take a minute); several in a row mean clients can't reach it:
see section 5.

## 5. Restarts and outages

**After anon restarts, clients may not reach the peer for up to an hour.** This was measured: after a restart of the peer's anon
(planned, by an automatic upgrade, or by a reboot) clients that were working kept trying the old route for about 50 minutes. Nothing
is lost meanwhile: messages wait in the senders' apps and go out when the peer is reachable again. AnonChat's apps fetch the peer's
details again after a few failed tries, which cuts the gap to a few minutes; older apps and other clients wait it out. So:

- don't restart `anonchat-mailbox-anon` without a reason. `sudo mailbox-peer update` restarts it only when its own service file
  changed, and says so;
- restarting the **peer** (`anonchat-mailbox-peer`) is fine: anon stays up, and clients reconnect within seconds;
- reboot at a quiet hour.

**The hidden service stops answering, with nothing wrong on the machine.** Seen once after anon had run for nearly three days: the
peer and the machine were fine, and anon's log showed `Giving up on launching a rendezvous circuit` every few seconds. Restarting
anon fixed it:

```
journalctl -u anonchat-mailbox-anon --since -1h | grep -c 'Giving up on launching a rendezvous circuit'
sudo systemctl restart anonchat-mailbox-anon          # only if the outside watch fails and that count is high
```

If you see this, please save the log (`journalctl -u anonchat-mailbox-anon --since -3h > anon-outage.log`) and report it; we pass
it on to the Anyone developers.

**The peer stopped and doesn't restart.** If `systemctl status anonchat-mailbox-peer` shows it failed with exit code 3, read
section 8. For any other failure, `journalctl -u anonchat-mailbox-peer -n 50` says why; the peer is restarted by systemd after 3
seconds for anything but damaged data.

## 6. Automatic upgrades

Ubuntu installs security updates by itself (`unattended-upgrades`). Some of them (glibc, OpenSSL, anon itself) restart the services
that use them, among them the peer's anon, and each such restart can keep clients away for up to an hour (section 5).

**Keep automatic security updates on.** An unpatched server is the bigger risk. To keep their restarts out of busy hours, move the
daily upgrade to a quiet time:

```
sudo systemctl edit apt-daily-upgrade.timer
```

and put in:

```
[Timer]
OnCalendar=
OnCalendar=*-*-* 04:00
RandomizedDelaySec=30m
```

Then `sudo systemctl restart apt-daily-upgrade.timer`. Ubuntu doesn't reboot by itself after an update unless
`Unattended-Upgrade::Automatic-Reboot` is set to `true`; if you set it, also set `Unattended-Upgrade::Automatic-Reboot-Time` to a
quiet hour.

The peer brings its own Node, so a Node update from Ubuntu never touches it. Node is updated with the peer's own releases.

## 7. Updating the peer

```
sudo mailbox-peer update anonchat-mailbox-peer-<version>-linux-x64.tar.gz      # the .sig file must sit next to it
```

What it does, in this order: checks the signature against the key you installed with (it refuses anything else); checks every file
against the release's list; runs the new release's self-tests; checks that the new release accepts your `peer.conf`; switches; restarts
the peer; checks that it answers. If the new peer doesn't start and answer within 30 seconds, the old release is put back by itself
(section 9). Messages and settings are kept. The last three releases stay in `/opt/anonchat-mailbox-peer/releases`.

`sudo mailbox-peer version` shows the version running. Don't edit files under `/opt/anonchat-mailbox-peer`: an update replaces
them, and `mailbox-peer check` reports them as changed. Settings belong in `/etc/anonchat-mailbox-peer/peer.conf`; for changes to a
service, use `sudo systemctl edit anonchat-mailbox-peer` (a drop-in survives updates).

## 8. The journal is damaged

**First, one known case that is not damage:** if the folder is `/var/lib/anonchat-mailbox-peer/data/peer` and the reason is "the
snapshot is incomplete", and the peer ran 0.2.3 or 0.2.4, the files are fine: those releases refused a snapshot they wrote themselves.
Update to 0.2.5 or later (section 7) and don't empty anything: the peer starts with everything it held.

The peer keeps a journal of everything it accepted. A power cut or a crash only ever leaves the last line half-written, and the
peer repairs that by itself at start-up (tested with 60 power cuts under load: nothing lost). If it finds damage that a crash can't
explain (a bad line in the middle, a missing file, a file whose contents changed), it **refuses to start, changes nothing**, and
exits with code 3. systemd then doesn't restart it. The log says which folder:

```
journalctl -u anonchat-mailbox-peer -n 20
# mailbox-peer: the journal in /var/lib/anonchat-mailbox-peer/data/mbx/<id> is damaged (...). Nothing was changed. ...
```

Damage like this means the disk or the file system has a fault, or someone changed files by hand. What to do:

1. **Keep a copy** of the store as it is, before anything else:
   ```
   sudo systemctl stop anonchat-mailbox-peer
   sudo tar -C /var/lib/anonchat-mailbox-peer -czf /root/mailbox-store-damaged-$(date +%F).tar.gz data
   ```
   It holds only sealed messages and records (section 12), but keep it as private as the server itself.
2. **Check the disk** (`dmesg | grep -i -E 'error|ext4'`, `sudo smartctl -a /dev/sda` if available, your provider's status page).
   With the disk image, also run a file system check on it:
   ```
   sudo systemctl stop 'var-lib-anonchat\x2dmailbox\x2dpeer-data.mount'
   sudo e2fsck -f /var/lib/anonchat-mailbox-peer/store.img
   sudo systemctl start 'var-lib-anonchat\x2dmailbox\x2dpeer-data.mount'
   ```
3. **Report it** with the log lines (not the store copy). Sometimes the damage can be repaired by hand.
4. **To run again at once**, start with an empty store. Everything that was held is then gone from this peer:
   ```
   sudo systemctl stop anonchat-mailbox-peer
   sudo mv /var/lib/anonchat-mailbox-peer/data /var/lib/anonchat-mailbox-peer/data.damaged      # without the disk image
   ```
   With the disk image (the copy from step 1 is all you keep):
   ```
   sudo systemctl stop 'var-lib-anonchat\x2dmailbox\x2dpeer-data.mount'
   sudo rm /var/lib/anonchat-mailbox-peer/store.img
   sudo /opt/anonchat-mailbox-peer/current/install.sh          # makes a new, empty image; keeps the address and the settings
   ```
   Without the image, `sudo systemctl start anonchat-mailbox-peer` after the `mv`. (The installer restarts the peer's anon, so
   clients may need up to an hour to reach it again, section 5.)
   The owners must join again with new invites. Senders whose messages were waiting there are refused from now on, so their apps fall
   back to the owner's other peer or to direct delivery.

## 9. An update that did not start

`mailbox-peer update` puts the old release back by itself when the new one doesn't start and answer, and says `back on <old
version>, which runs`. Nothing else is needed; please report the update's output. The old release is safe to run because the store's
files were not changed.

One exception: a release that changes how the store's files are kept says so (its data format is higher). If such an update fails,
the old release is **not** put back, because it might not read what the new one wrote. The update then stops with a message saying
so; the peer stays stopped. Keep the output and report it; don't install the old release by hand.

## 10. More space

The disk image is made once, from `disk_budget`, at install time. To grow it (here to a 10 GiB budget, an 11 GiB image):

```
M='var-lib-anonchat\x2dmailbox\x2dpeer-data.mount'; IMG=/var/lib/anonchat-mailbox-peer/store.img
df -h /var/lib                                     # the system disk needs the extra space, plus 2 GiB
sudo systemctl stop anonchat-mailbox-peer
sudo systemctl stop "$M"
sudo fallocate -l 11G $IMG
sudo e2fsck -f $IMG
sudo resize2fs $IMG
sudo systemctl start "$M"
sudo nano /etc/anonchat-mailbox-peer/peer.conf     # disk_budget=10GiB, and max_mailboxes or mailbox_quota if you want more
sudo systemctl start anonchat-mailbox-peer
sudo mailbox-peer status
```

anon is not restarted by this, so clients don't notice beyond a minute or two. Shrinking an image isn't supported: make a new install
instead.

## 11. Backups

**Don't back up the store.** Messages in it are gone within 7 days anyway, and putting an old copy back brings back messages that
were already collected and loses the newer records. If the store is lost, owners join again (section 8, step 4).

**Do back up the address key**, if you want to keep the peer's address when you move to a new server or reinstall:

```
sudo tar -C /var/lib/anonchat-mailbox-peer/anon -czf /root/mailbox-address-key.tar.gz service
```

Keep it offline and private: whoever has this key can put up a peer at your address. (They still can't read messages, forge them, or
learn who sent them; and the apps are built to stay safe against such a peer. But owners would send their collections there.) To
use it on a new server, put the `service` folder back into `/var/lib/anonchat-mailbox-peer/anon/` (owned by `anonchat-mbx-anon`,
mode 0700) before running the installer.

## 12. What the peer knows, and what a takedown can obtain

| | The peer has | The peer does not have |
|---|---|---|
| Messages | Sealed messages for up to 7 days, each with its size step (4 KiB, 64 KiB, then steps of 512 KiB), the hour it expires and the time it arrived (the exact time only while it is held; within about an hour after it is collected, only the hour is left) | Their content, their sender, the recipient's name |
| Senders | One stable pseudonym per sender per mailbox (a hash of a random token) | Who the sender is, their address, their IP |
| Owners | Mailbox IDs, a hash of each owner's secret, the hour they last collected (the running peer knows the exact time); in invite mode, your invite labels | Who the owner is (except through your labels), their address, their IP |
| Records | That a message was collected or expired, and in which hour, for 30 days | Anything about its content |
| Logs | Counters (requests, drops, refusals, errors) | Tokens, mailbox IDs, message IDs, times of requests |
| Network | Nothing: the peer itself has no network. Its anon knows the network's relays it uses | Any client's IP address: hidden-service clients come through the network, never directly |

So **a takedown or seizure of the server can obtain**: sealed messages of the last 7 days that were not yet collected, the
pseudonyms and records above, your invite labels if you used them, and the address key (which lets someone run a peer at your
address). It can't obtain the content of any message, who sent it, who the owners are (other than by labels), or anyone's IP
address. Messages that were collected are deleted at once; messages nobody collects are deleted when they expire.

What you can say truthfully to a request: you run a store for sealed messages; you can't read them, and you don't know who sends them
or who collects them.

## 13. Next to a relay

If the same server (or the same IP address) also runs a public Anyone relay, the two can be linked: the relay's IP address is public,
and both go down and come back together (reboots, outages, maintenance), which an observer watching both can notice over time. That
would tell them roughly where the peer is hosted, not who uses it. If that matters to you, run the peer on a server without a relay.
The peer's own anon never runs as a relay (`ORPort 0`).

## 14. A transparency notice

If you publish anything about your peer (a website, a forum post), this template says what it does and doesn't do. Adapt it:

> **About this AnonChat mailbox peer.** This server holds messages for AnonChat users who are offline, until their app collects them.
> Every message is sealed by the sender's app for the recipient's app before it reaches this server: we can't read any message, and
> we don't know who sent it. We don't know the IP address of anyone who uses this peer. Messages are deleted as soon as they are
> collected, and after 7 days at most if they are not. We keep no logs of requests.
> If we receive a legal request, the most we could hand over is: sealed messages of the last 7 days that were not yet collected,
> random pseudonyms, the arrival times of messages not yet collected, and the hours other messages were collected. [In invite mode: the labels we gave our
> invites.] We have received [no] such requests as of [date].
> Run by: [name or pseudonym] · Contact: [how to reach you]

Keep the last part current, and only say what is true for your peer.

## 15. Removing the peer

```
sudo /opt/anonchat-mailbox-peer/current/uninstall.sh             # keeps the store, the address key and the settings
sudo /opt/anonchat-mailbox-peer/current/uninstall.sh --purge     # deletes them too: held messages and the address are gone for good
```

Before removing a peer that others use, tell its owners: their apps will move to their other peer, but messages waiting here are lost.

## 16. Files and commands

| Path | What it is |
|---|---|
| `/etc/anonchat-mailbox-peer/peer.conf` | Settings (mode, budget, mailboxes, quota, how long messages are kept). Restart the peer after a change |
| `/etc/anonchat-mailbox-peer/anonrc` | The peer's anon (a hidden service only). Kept on updates |
| `/etc/anonchat-mailbox-peer/allowed_signers` | The release key; updates must be signed with it |
| `/var/lib/anonchat-mailbox-peer/store.img` | The store's disk image (root's only) |
| `/var/lib/anonchat-mailbox-peer/data` | The store (the image, mounted there) |
| `/var/lib/anonchat-mailbox-peer/anon/service` | The address key and `hostname` (the address) |
| `/opt/anonchat-mailbox-peer/current` | The release running (Node included); `releases/` keeps the last three |
| `/run/anonchat-mailbox-peer/peer.sock` | Where anon reaches the peer · `admin.sock`: where `mailbox-peer` reaches it |

| Command | |
|---|---|
| `sudo mailbox-peer status` / `stats` | State, space, mailboxes (`--json` for the raw answer) |
| `sudo mailbox-peer invite create / list / revoke ID` | Invites |
| `sudo mailbox-peer mailbox delete ID --yes` | Delete a mailbox and what it holds |
| `sudo mailbox-peer check [--socks HOST:PORT]` | Check the install (no network of its own, hardening, the hidden service, ...) |
| `sudo mailbox-peer update FILE.tar.gz` | Update to a signed release |
| `sudo mailbox-peer version` | The version running |
| `systemctl status anonchat-mailbox-peer anonchat-mailbox-anon` | The two services |

| Setting in `peer.conf` | Default | |
|---|---|---|
| `mode` | `private` | `private` or `invite` (section 1) |
| `disk_budget` | `5GiB` | Everything the peer stores; the image is this + 1 GiB |
| `max_mailboxes` | `25` | mailboxes × quota must fit in 80 % of the budget |
| `mailbox_quota` | `160MiB` | Uncollected messages per mailbox |
| `max_keep` | `7d` | The longest a message is kept (1 hour to 30 days) |
| `idle_delete` | `90d` | A mailbox nobody collects from is deleted after this |
| `token_cap` | `50%` | The share of a mailbox's quota one contact may fill |
