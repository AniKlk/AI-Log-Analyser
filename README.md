# AI Log Analyser

A unified log analysis project with two bot implementations:

- **Slack bot**: `slack-log-bot`
- **Teams bot**: `teams-log-bot`

Both bots provide:
- Upload/analysis of CIL log files (`.xls`, `.xlsx`, `.csv`, `.log`, `.txt`)
- Time-loss detection
- Error extraction
- Section attempt detection
- Issue-code driven log reload (`issue <confirmation_code>`) via PowerShell script
- Highlight and export support

---

## Repository structure

```
AI-Log-Analyser/
  README.md
  app.js
  index.html
  style.css
  slack-log-bot/
    package.json
    .env
    README.md (slack-specific)
    src/
      index.js
      slackBot.js
      logAnalyzer.js
      conversationalQa.js
      ...
  teams-log-bot/
    package.json
    .env
    README.md (teams-specific)
    src/
      index.js
      logAnalysisBot.js
      logAnalyzer.js
      ...
  cil.ps1
```

---

## Shared features

### CIL log analysis
- Parsing of raw text and Excel logs into event records
- Time-loss windows detection when exam is paused/resumed while section timer runs
- Technical issue classification (errors/failures/network etc.)
- Section attempt/candidate progress metrics
- `firstTimestamp`/`lastTimestamp` heuristics for start/end timing

### Commands
- `help` / `what can you do`
- `issue <confirmation_code>` (fetch from DB via `cil.ps1`)
- `highlight errors` / `show errors`
- `export errors` / `download errors`
- `download logs` / `export logs` (full CSV)
- Follow-up natural questions: time loss, how many sections, error summary, submission/exit times
- `reset` to clear session and reload

---

## Setup: common prerequisites

1. Install Node.js >= 18
2. Install dependencies in each bot folder:
   ```bash
   cd slack-log-bot
   npm install
   cd ../teams-log-bot
   npm install
   ```
3. Configure `.env` for each bot (see below)
4. Create or adapt `cil.ps1` in `C:\Ani\ScriptRunner\Diagnostic\cil.ps1`
   - Includes DB lookup + log query + `MAX_ROWS` control
   - `MAX_ROWS=0` => no limit
   - When running from environment via bot, pass `-MaxRows` value to ensure full results

---

## Setup: Slack bot

### Environment variables (`slack-log-bot/.env`)
```env
SLACK_BOT_TOKEN=xoxb-...
SLACK_SIGNING_SECRET=...
SLACK_APP_TOKEN=xapp-...
USE_SOCKET_MODE=true
PORT=3000
ISSUE_SCRIPT_PATH=C:\Ani\ScriptRunner\Diagnostic\cil.ps1
ALLOW_ISSUE_SCRIPT=true
MAX_ROWS=0
```

### Run
```bash
cd slack-log-bot
npm start
```

### grpc/OAuth scopes (Slack app)
- `chat:write`
- `files:write`
- `commands` (if slash command available)
- `app_mentions:read` etc.

---

## Setup: Teams bot

### Environment variables (`teams-log-bot/.env`)
```env
MicrosoftAppId=...
MicrosoftAppPassword=...
ISSUE_SCRIPT_PATH=C:\Ani\ScriptRunner\Diagnostic\cil.ps1
ALLOW_ISSUE_SCRIPT=true
MAX_ROWS=0
PORT=3978
```

### Run
```bash
cd teams-log-bot
npm start
```

### Teams setup
- Configure Bot in Azure/EasyAuth + Messaging endpoint `https://<your-host>/api/messages`
- Add service permissions as required

---

## PowerShell script: `cil.ps1`

Key points:
- Accepts `-ConfirmationCode` and optional `-MaxRows`
- Uses DB lookup in `ptc_sr_db` for matching confirmation code
- Selects target `Pas_SecureAssess` or `Cinstitute_SecureAssess` by client code
- Queries log table and returns JSON
- `Read-AllRows` bound by `-Limit $MaxRows` (0=no-limit)

---

## Debugging checklist

1. Confirm the bot logs: `Running issue script ...` and `MaxRows=...` from PS script
2. Confirm `process.env.MAX_ROWS` in Node process
3. Test with `issue 0000000108956801` and check output row count
4. If count is still 2000, verify script receives `-MaxRows 0` and query returns more rows

---

## Notes

- Teams generated CSV is posted as text preview; Slack can upload full file via API.
- Sensitive data must stay on internal network: no external LLM calls unless explicitly allowed.
- You can extend both bots with additional AI investigation, risk scoring, and format conversion.
