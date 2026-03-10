# Slack Conversational CIL Bot

Conversational Slack bot for CIL logs.

## What it does

1. User uploads a CIL file (`.xls`, `.xlsx`, `.log`, `.txt`, `.csv`).
2. Bot analyzes it and stores a session for that user in that thread/channel.
3. User asks follow-up questions in chat, for example:
   - Was there any time loss?
   - Were there any technical issues?
   - How many sections did candidate attempt?
   - Which sections were attempted?
   - Give me a non-technical summary

## Time-loss rule enforced

Time loss is calculated when the exam is paused (or scheduled break is active) and section timer keeps running until exam resume or timer stop.

## Setup

1. Create Slack app from manifest:
   - Use `slack-app/manifest.yaml`
2. Enable Socket Mode and create app-level token (`connections:write`)
3. Install app to workspace and collect:
   - `SLACK_BOT_TOKEN` (`xoxb-...`)
   - `SLACK_SIGNING_SECRET`
   - `SLACK_APP_TOKEN` (`xapp-...`) for Socket Mode

## Run

```bash
cd slack-log-bot
cp .env.example .env
npm install
npm start
```

## Required env vars

- `SLACK_BOT_TOKEN`
- `SLACK_SIGNING_SECRET`
- `SLACK_APP_TOKEN` (if `USE_SOCKET_MODE=true`)
- `USE_SOCKET_MODE=true` (default)
- `PORT=3000`

## Notes

- Session memory is in-process (in-memory map). Restarting bot clears active sessions.
- Ask `reset` in chat to clear current session and upload a new file.
- For private file download, bot uses Slack `files:read` scope and `url_private_download`.
