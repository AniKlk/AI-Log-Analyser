# Teams Log Analysis Bot

A Microsoft Teams bot that accepts uploaded log files or pasted log text and returns:

- Time loss during pause windows (when section timer runs while exam is paused)
- Error detection (error/exception/fatal/failed patterns)
- Summary in text + Adaptive Card

## Supported input

- `.log`, `.txt`, `.csv`
- `.xls`, `.xlsx`
- Plain text pasted in chat

## Time-loss rule implemented

Time loss is calculated whenever the exam is in `paused` state and section timer is still `running`.

Examples handled:

- `exam paused` -> `exam resumed` while timer never stopped: full pause duration counted as time loss.
- `exam paused` -> `timer stopped` -> `exam resumed`: only paused-and-running duration counted.

## 1) Create Azure Bot registration

1. In Azure, create an **Azure Bot** (or Bot Channels Registration).
2. Add the **Microsoft Teams** channel.
3. Copy:
   - `Microsoft App ID`
   - App secret/password

## 2) Configure and run locally

```bash
cd teams-log-bot
cp .env.example .env
# edit .env with your real credentials
npm install
npm start
```

The bot endpoint is:

- `http://localhost:3978/api/messages` (local)

For Teams testing, expose local endpoint with a tunnel (for example ngrok) and set Azure Bot messaging endpoint to:

- `https://<your-tunnel-domain>/api/messages`

## 3) Prepare Teams app package

In `teams-app/manifest.json`, replace:

- `REPLACE-WITH-TEAMS-APP-ID` with a new GUID for Teams app package ID
- `REPLACE-WITH-MICROSOFT-APP-ID` with your Azure Bot App ID
- Developer/URL fields

Add icon files in `teams-app/`:

- `color.png` (192x192)
- `outline.png` (32x32)

Then zip the `teams-app` folder contents (`manifest.json`, `color.png`, `outline.png`) as your Teams app package and upload it in Teams Developer Portal.

## 4) Use in Teams

1. Open bot chat.
2. Upload a log file OR paste logs directly.
3. Bot responds with:
   - total lines
   - error count
   - total time loss
   - time-loss windows
   - top errors

## Notes

- The parser uses keyword-based event detection for:
  - `exam paused`
  - `exam resumed`
  - `timer started`
  - `timer stopped`
- If your CIL logs use different phrases, update regex patterns in:
  - `src/logAnalyzer.js`

