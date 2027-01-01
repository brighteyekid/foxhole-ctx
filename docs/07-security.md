---
title: Security
description: What foxhole-ctx protects, how, and what it doesn't cover.
---

Your conversations can hold private information, so foxhole-ctx treats every web page and every agent as untrusted.

## Nothing leaves your computer

The daemon accepts connections from your own machine only, and the project has no server, account, or telemetry. Your agents do send the context they read to their own model provider, as they do with your code.

## Web pages can't reach the daemon

Any site you visit could try to call a service on your machine. The daemon refuses these requests:

- **Unknown `Host` header:** blocks DNS rebinding, where a hostile domain points at `127.0.0.1`.
- **Unknown `Origin` header:** only the dashboard and your paired extension are allowed.
- **No valid token:** guessing is limited to 30 failures a minute.

Pairing and dashboard codes work once and expire after two minutes. Each extension token works only for the extension that received it.

## What each client can do

| | You (`ctx`, dashboard) | Extension | Agents (MCP) |
| :--- | :--- | :--- | :--- |
| Save memories and conversations | Yes | Yes | Yes |
| Read project context and search | Yes | Yes | Yes |
| List full transcripts | Yes | No | No |
| Pin memories | Yes | No | No |
| Change settings | Yes | No | No |

## Secrets are removed before saving

Text is checked before it reaches the database or the search index. Known formats are replaced, for example with `[REDACTED:GITHUB_TOKEN]`:

- AWS, GitHub, OpenAI, Anthropic, Google, Slack, Stripe, npm, and GitLab keys
- JWTs, `Bearer` tokens, cookies, and private keys
- passwords in database URLs, and fields with names such as `password` or `secret`

This is pattern matching. A secret in an unusual format can get through, so don't rely on it alone.

## Files

The data folder is readable only by you (`0700`). So are the database, tokens, and backups (`0600`).

## Limits

- **Other programs you run** have your permissions, so they can read the token and the database. The database is not encrypted.
- **Prompt injection:** saved web content is labelled as notes rather than instructions, and only pinned entries are presented as yours. A model can still be influenced by text it reads.
- **Older data** is not checked again when the redaction rules improve.

## Report a vulnerability

Please [report it privately on GitHub](https://github.com/brighteyekid/foxhole-ctx/security/advisories/new).
