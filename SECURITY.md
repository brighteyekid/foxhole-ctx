# Security policy

## Supported versions

| Version | Supported |
| :--- | :--- |
| 2.1.x | Yes |
| 2.0.0 | No. Any local program could request its access token. Please update |

## Report a vulnerability

Please [report it privately on GitHub](https://github.com/brighteyekid/foxhole-ctx/security/advisories/new). Do not open a public issue.

Include the version, your operating system, and the smallest steps that show the problem. Please don't include real conversations or tokens.

## In scope

- A website or another extension that reads or changes data through the daemon
- An agent or the extension doing something [only the user may do](./docs/07-security.md#what-each-client-can-do)
- A known secret format that is saved without being removed
- Stored text that runs as code in the dashboard or the extension

## Out of scope

- Programs that already run as your user
- The [documented limits](./docs/07-security.md#limits)
