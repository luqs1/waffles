# Security

## Reporting a problem

Please don't open a public issue. Use GitHub's private vulnerability reporting
on this repository (Security › Report a vulnerability). Say what you found, how
to reproduce it, and what it lets someone do. We'll reply within a few days.

There's no bug bounty. Test against your own accounts, not other people's
messages.

## What the client does

Each device has its own X25519 and Ed25519 keys, kept on that device. Every
event is signed by the sender and sealed (NaCl box) to each recipient device.
Files are encrypted with a fresh key; the network service stores only
ciphertext, and the key travels inside the sealed message. See
[docs/protocol.md](docs/protocol.md) for the wire format.

The network service sees accounts, contacts, relationship labels, device
public keys, who sends to whom and when, sizes and presence.
