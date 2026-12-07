# Bubbles

An iMessage client for Linux, backed by a [BlueBubbles Server](https://bluebubbles.app) running
on a Mac. Dark, translucent, Messages-style UI built with Tauri 2 (Rust + HTML/CSS) for KDE
Plasma on Wayland.

![Bubbles showing a conversation and the chat list (demo data)](docs/screenshot.webp)

Not affiliated with or endorsed by Apple or the BlueBubbles project. iMessage is a trademark
of Apple Inc. Bubbles talks only to your own BlueBubbles Server, never to Apple's servers.

## Security model

- **Tailnet only.** Bubbles speaks plain `http` to the server's Tailscale address; WireGuard
  provides the encryption. The client refuses `https`/other schemes rather than pretending to
  offer transport security it doesn't have. The Mac firewalls port 1234 to the tailnet.
- **The password never reaches the web UI.** It's stored in KWallet (Secret Service API) and
  used only by the Rust side for REST calls, the Socket.IO connection, and the `bbmedia://`
  protocol that serves attachments to the UI.
- **The UI can't reach the network.** The CSP allows only the app itself, IPC, and `bbmedia:`;
  capabilities grant only window controls and Bubbles' own commands.
- **No inbound ports.** Live updates use an outgoing Socket.IO connection (no webhooks).
- Server error messages are scrubbed of URLs, which would contain the password.
- Attachments are cached in `~/.cache/bubbles/media` (mode 0700).

## Without the Private API

Works with a stock BlueBubbles Server (SIP left on): chats, history, sending text and
attachments (pick, paste or drag in photos, videos and files; videos and audio play in the app),
delivered/read receipts, incoming tapbacks, notifications. Not available:
sending tapbacks, typing indicators, replies/effects, and marking chats read *on the Mac*
(Bubbles tracks read state locally).

## Development

```sh
nix develop
cd src-tauri && cargo tauri dev
```

Build the package: `nix build`. The flake's `nixpkgs` follows the host's `nixos-26.05`.

Frosted glass comes from KWin's `org_kde_kwin_blur` protocol, requested on GTK's own Wayland
surface (`src-tauri/src/blur.rs`).

## License

MIT. See [LICENSE](LICENSE).
