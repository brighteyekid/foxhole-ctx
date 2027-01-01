---
title: Browser extension
description: Save ChatGPT, Claude, and Gemini conversations, and bring context back into a chat.
---

The extension works in Brave, Chrome, and other Chromium browsers. It only reads a page when you ask it to.

## Install

1. Build the project as described in [Getting started](./01-getting-started.md).
2. Open `brave://extensions` or `chrome://extensions` and turn on **Developer mode**.
3. Select **Load unpacked** and choose `apps/brave-extension/dist`.
4. Run `ctx pair` in a terminal, open the extension, and enter the code. It works once, for two minutes.

Reload the extension on the same page after each rebuild.

## Save a conversation

Open a chat, open the extension, choose a project, and select **Save conversation**. Saving the same chat again adds only the new messages. If you edit a message that is already saved, the saved copy does not change.

foxhole-ctx then looks for lines that state something worth keeping, and stores each one as a memory:

| Line in the chat | Saved as |
| :--- | :--- |
| `Decision: use SQLite` or "we decided to …" | Decision |
| `Constraint: …`, `Rule: …`, or "do not use …" | Constraint |
| `TODO: …` or `Next step: …` | Task |
| `Open question: …` | Open question |

These are fixed text rules, not a language model, so nothing leaves your computer. Memories found this way are marked as automatic until you confirm them.

## Bring context into a chat

Select **Copy context**, then paste it into the chat. You get the project's pinned constraints, tasks, decisions, and handoffs, up to 8,000 characters.

## Permissions

| Permission | Why |
| :--- | :--- |
| `chatgpt.com`, `chat.openai.com`, `claude.ai`, `gemini.google.com` | Read the conversation you choose to save |
| `127.0.0.1:4777` | Talk to the daemon |
| `activeTab`, `scripting` | Read the open tab if it was loaded before the extension |
| `storage` | Keep the pairing token and your last project |

## Unpair

Select **Unpair** in the extension to revoke its token. To revoke every browser, delete `~/.foxhole-ctx/clients.json`.
