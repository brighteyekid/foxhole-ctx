# Contributing to foxhole-ctx

Thanks for helping. For anything larger than a small fix, please open an issue first so we can agree on the approach. Report security problems [privately](https://github.com/brighteyekid/foxhole-ctx/security/advisories/new).

## Set up

You need Node.js 22.22.2 or a later 22 release.

```bash
git clone https://github.com/brighteyekid/foxhole-ctx.git
cd foxhole-ctx
npm ci
npm run build
npx playwright-core install chromium
npm test
```

Without Chromium, the browser test is skipped. Tests use temporary folders and never touch your own `~/.foxhole-ctx`.

The code is described in [Architecture](./docs/08-architecture.md).

## Commands

| Command | What it does |
| :--- | :--- |
| `npm run build` | Build every package. Tests run against the build |
| `npm test` | Run all tests |
| `npm run typecheck` | Check types |
| `npm run lint` | Check code style |
| `npm run format` | Fix code style |
| `npm run check:repo` | Look for personal paths, credentials, and database files |
| `npm run dev --prefix website` | Run the website locally |

## Pull requests

- Add a test that fails without your change.
- Update `docs` if behavior changes, and add an entry to `CHANGELOG.md`.
- Use made-up data in fixtures. Never commit a real conversation, token, or path.

CI must pass before a pull request is merged.

## Website deployment

Vercel builds the static site in `website` and deploys `main`. `vercel.json` names a static framework (`eleventy`) on purpose, so that Vercel does not treat the repository as a Fastify server.
