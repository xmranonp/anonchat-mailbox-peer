# AnonChat mailbox peer

A mailbox peer keeps messages for [AnonChat](https://github.com/xmranonp/AnonChat) users while their app is closed, until they
collect them. It is a small store behind an Anyone hidden service.

Everything it holds is sealed by the sender's app for the recipient's app. The peer:
- never has a key and never sees a message's text;
- doesn't know who sent a message or whose mailbox it is;
- never sees anyone's IP address;
- has no network of its own: its own anon reaches it through a Unix socket.

**Running a peer?** Start with [QUICK-GUIDE.md](QUICK-GUIDE.md); the full guide is
[packaging/OPERATOR-GUIDE.md](packaging/OPERATOR-GUIDE.md).

**Using one?** In AnonChat 1.1.1 or later: Settings → Mailbox swarm → Add a peer, with the peer's address and an invite from its
operator.

## How it works

- **Mailboxes:** an owner opens a mailbox on the peer with a one-time invite from the operator. They can use up to 4 peers.
- **Tokens:** each of the owner's contacts gets a random token for that mailbox. The peer only stores a hash of it, and uses it to
  enforce limits per contact.
- **Sealed drops:** a contact's app seals each message with HPKE (RFC 9180; P-256, HKDF-SHA256, AES-256-GCM) to a key of the
  owner's and pads it to a size step. It then drops it at the peer under its token.
- **Collecting:** the owner's app waits for new drops, collects them, and acknowledges each one. A collected drop is deleted at
  once; one that is never collected is deleted when it expires (after 7 days at most, by default).
- **What the sender sees:** the sender's app can ask whether a drop was collected. AnonChat shows 📮 until it is, then ✓.

Requests, over HTTP on a Unix socket: `hello`, `join`, `tokens`, `info`, `drop`, `status`, `wait`, `collect`, `ack`, `leave`.
The operator uses a second socket (mode 0600) through the `mailbox-peer` tool.

## What a seized server shows

**It can show:**
- sealed messages that weren't collected yet (at most the last 7 days, by default);
- random pseudonyms and mailbox IDs;
- the arrival time of messages still waiting, and for 30 days the hour other messages were collected or expired;
- invite labels, in invite mode only;
- the address key.

**It never shows:**
- a message's content;
- who sent a message, or who owns a mailbox;
- anyone's IP address.

Times written to disk are rounded to the hour, except a waiting message's arrival time, and the peer keeps no request log.
The full table is in the operator guide, section 12.

## Security

Please report security problems privately to xmranonp@tuta.io, not in a public issue. See [SECURITY.md](SECURITY.md).

## License

[AGPL-3.0-or-later](LICENSE), the same as AnonChat.
