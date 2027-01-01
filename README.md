<div align="center">
  <a href="https://foxhole-ctx.vercel.app">
    <img alt="foxhole-ctx logo" src="./assets/logo.svg" height="96">
  </a>
  <h1>foxhole-ctx</h1>

<a href="https://github.com/brighteyekid/foxhole-ctx/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/brighteyekid/foxhole-ctx/ci.yml?branch=main&style=for-the-badge&labelColor=000000&label=CI"></a>
<a href="https://github.com/brighteyekid/foxhole-ctx/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/brighteyekid/foxhole-ctx?style=for-the-badge&labelColor=000000"></a>

</div>

foxhole-ctx gives all your AI tools one memory. Save a conversation from ChatGPT, Claude, or Gemini, and your coding agent knows what you decided. Everything stays in one SQLite database on your computer.

It works with Brave and Chrome, OpenCode, AGY, and any MCP client. [See how it works.](https://foxhole-ctx.vercel.app)

## Getting started

You need Linux or macOS, and Node.js 22.22.2 or a later 22 release.

```bash
# 1. Build and test
git clone https://github.com/brighteyekid/foxhole-ctx.git ~/foxhole-ctx
cd ~/foxhole-ctx
npm ci && npm run build && npm test

# 2. Put ctx on your PATH and start the daemon
mkdir -p ~/.local/bin && ln -sf "$PWD/cli/dist/cli.js" ~/.local/bin/ctx
ctx daemon start

# 3. Check that everything works
ctx doctor
```

Then connect your [browser](https://foxhole-ctx.vercel.app/docs/browser-extension) and your [coding agents](https://foxhole-ctx.vercel.app/docs/coding-agents).

## How it works

- **Save:** the extension stores a conversation when you ask it to, and picks out decisions, constraints, and tasks with fixed text rules.
- **Recall:** agents call `ctx_brief` and get pinned constraints first, then tasks, decisions, and handoffs.
- **Decide:** when two memories contradict each other, both are marked as disputed until you choose one.

Only you can pin a memory. Agents can't change or remove a pinned one.

## Security

The daemon listens on `127.0.0.1` only and checks the host, origin, and token of every request for data. Known secret formats are removed before anything is saved. Read the [security page](https://foxhole-ctx.vercel.app/docs/security) for the limits.

Found a vulnerability? Please [report it privately](https://github.com/brighteyekid/foxhole-ctx/security/advisories/new).

## Documentation

Read the full documentation at [foxhole-ctx.vercel.app/docs](https://foxhole-ctx.vercel.app/docs/getting-started), or in [`docs`](./docs).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

[MIT](./LICENSE)
