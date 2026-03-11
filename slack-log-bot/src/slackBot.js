const { App } = require('@slack/bolt');
const { execFile } = require('child_process');
const {
  parseWorkbookBuffer,
  parseTextToRecords,
  analyzeText,
  analyzeRecordsDeterministic,
  buildSummaryText
} = require('./logAnalyzer');
const {
  buildKnowledge,
  buildInitialPrompt,
  answerQuestion
} = require('./conversationalQa');

const SUPPORTED_EXTENSIONS = ['.log', '.txt', '.csv', '.xls', '.xlsx'];

// In-memory session store: keyed by channel + thread + user.
const sessionStore = new Map();

function sessionKey(message) {
  const channel = message.channel || 'unknown-channel';
  const thread = message.thread_ts || message.ts || 'no-thread';
  const user = message.user || 'unknown-user';
  return `${channel}:${thread}:${user}`;
}

function getSession(message) {
  return sessionStore.get(sessionKey(message));
}

function setSession(message, session) {
  sessionStore.set(sessionKey(message), session);
}

function clearSession(message) {
  sessionStore.delete(sessionKey(message));
}

function isSupportedFile(name) {
  const lower = String(name || '').toLowerCase();
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function sanitizeText(text) {
  if (!text) return '';
  return String(text).replace(/<@[^>]+>/g, '').trim();
}

function analyzeScriptOutput(output) {
  const normalized = String(output || '').toLowerCase();
  const markers = {
    errors: /error|exception|failed|denied|unreachable/i,
    warnings: /warning|deprecated|slow|timeout/i,
    success: /success|ok|completed|done/i
  };

  const found = [];
  if (markers.errors.test(normalized)) found.push('Detected potential errors or issues.');
  if (markers.warnings.test(normalized)) found.push('Detected warnings or caution messages.');
  if (markers.success.test(normalized)) found.push('Success signs found in output.');

  if (!found.length) {
    found.push('No explicit success/error keywords found; output looks neutral.');
  }

  return found.join(' ');
}

function buildErrorHighlights(records, errors) {
  if (!errors || !errors.length) return 'No errors found in the loaded log.';

  const lines = errors.slice(0, 10).map((e, idx) => {
    const trimmed = String(e.message || '').replace(/\s+/g, ' ').trim();
    return `${idx + 1}. line ${e.line || '?'} @${e.timestamp || 'N/A'}: ${trimmed}`;
  });

  return `Detected ${errors.length} error event(s) in log. Top matches:\n${lines.join('\n')}\n\nType \`export errors\` to generate a CSV for download.`;
}

function buildErrorsCsv(records, errors) {
  const header = 'line,timestamp,message';
  const rows = errors.map((e) => {
    const line = e.line || '';
    const timestamp = e.timestamp || '';
    const message = String(e.message || '').replace(/"/g, '""');
    return `${line},${timestamp},"${message}"`;
  });

  return [header, ...rows].join('\n');
}

function buildAllLogsCsv(records) {
  const header = 'line,timestamp,description,data,raw';
  const rows = (records || []).map((r) => {
    const line = r.index || '';
    const timestamp = r.timestamp ? r.timestamp.toISOString() : '';
    const description = String(r.description || '').replace(/"/g, '""');
    const data = String(r.data || '').replace(/"/g, '""');
    const raw = String(r.raw || '').replace(/"/g, '""');
    return `${line},${timestamp},"${description}","${data}","${raw}"`;
  });

  return [header, ...rows].join('\n');
}

async function uploadCsvWithFallback(client, channel, csv, filename, comment) {
  const buf = Buffer.from(csv, 'utf-8');
  try {
    await client.files.upload({
      channel,
      file: buf,
      filename,
      filetype: 'csv',
      initial_comment: comment
    });
  } catch (error) {
    if (error.code === 'slack_webapi_platform_error' && error.data && error.data.error === 'method_deprecated') {
      // fallback to the v2 method in case files.upload is deprecated
      await client.files.uploadV2({
        channel_id: channel,
        content: csv,
        filename,
        filetype: 'csv',
        initial_comment: comment
      });
    } else {
      throw error;
    }
  }
}


function runIssueScript(issueCode) {
  const scriptPath = String(process.env.ISSUE_SCRIPT_PATH || '').trim();
  if (!scriptPath) {
    throw new Error('ISSUE_SCRIPT_PATH is not configured in environment variables.');
  }

  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-ConfirmationCode',
    issueCode
  ];

  const maxRows = Number(process.env.MAX_ROWS || 0);
  if (!Number.isNaN(maxRows) && maxRows >= 0) {
    args.push('-MaxRows', String(maxRows));
  }

  return new Promise((resolve, reject) => {
    execFile('powershell.exe', args, { windowsHide: true, timeout: 120000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Script failed: ${error.message}${stderr ? ` - ${stderr.trim()}` : ''}`));
        return;
      }
      const output = String(stdout || '').trim();
      resolve(output || 'Script executed successfully but returned no output.');
    });
  });
}

function buildKnowledgeBlocks(knowledge) {
  return [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: 'CIL Log Loaded'
      }
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: [
          `*File:* ${knowledge.sourceName}`,
          `*Lines:* ${knowledge.totalLines}`,
          `*Time loss:* ${knowledge.totalTimeLoss} (${Math.round(knowledge.totalTimeLossSeconds)} sec)`,
          `*Technical issues:* ${knowledge.totalErrors}`,
          `*Sections attempted:* ${knowledge.sectionAttemptCount}`
        ].join('\n')
      }
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: 'Ask a question now, for example: *Was there any time loss?* or *How many sections did candidate attempt?*'
      }
    }
  ];
}

function buildAnswerBlocks(answer) {
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: answer
      }
    }
  ];
}

async function downloadSlackFile(file, botToken) {
  const name = file.name || file.title || 'attachment.log';
  const url = file.url_private_download || file.url_private;

  if (!url) {
    throw new Error('Missing private download URL.');
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${botToken}`
    }
  });

  if (!response.ok) {
    throw new Error(`Failed to download file (${response.status})`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return {
    name,
    buffer: Buffer.from(arrayBuffer)
  };
}

function recordsFromBuffer(buffer, fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.xls') || lower.endsWith('.xlsx')) {
    return parseWorkbookBuffer(buffer);
  }
  return parseTextToRecords(buffer.toString('utf-8'));
}

async function processFiles({ app, message, say }) {
  const files = message.files || [];
  if (!files.length) return false;

  const seen = new Set();
  let anyProcessed = false;

  for (const file of files) {
    const dedupeKey = String(file.id || `${file.name || file.title || ''}:${file.size || ''}`);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    try {
      const fileName = file.name || file.title || '';
      if (!isSupportedFile(fileName)) {
        await say({
          thread_ts: message.thread_ts || message.ts,
          text: `Unsupported file: ${fileName || 'unknown'}. Supported: ${SUPPORTED_EXTENSIONS.join(', ')}`
        });
        continue;
      }

      const { name, buffer } = await downloadSlackFile(file, app.client.token);
      const records = recordsFromBuffer(buffer, name);
      const analysis = analyzeRecordsDeterministic(records, name);
      const knowledge = buildKnowledge({ sourceName: name, records, analysis });

      setSession(message, {
        knowledge,
        analysis,
        records,
        loadedFileName: name,
        loadedAt: new Date().toISOString()
      });

      await say({
        thread_ts: message.thread_ts || message.ts,
        text: `${buildInitialPrompt(knowledge)}\n\n${buildSummaryText(analysis)}`,
        blocks: buildKnowledgeBlocks(knowledge)
      });

      anyProcessed = true;
    } catch (error) {
      await say({
        thread_ts: message.thread_ts || message.ts,
        text: `Could not analyze file \`${file.name || 'unknown'}\`: ${error.message}`
      });
    }
  }

  return anyProcessed;
}

async function processTextMessage({ app, message, say }) {
  const cleaned = sanitizeText(message.text);
  if (!cleaned) return;

  const lower = cleaned.toLowerCase();
  const session = getSession(message);

  const wantsHighlight = /highlight/.test(lower);
  const wantsCsv = /download|csv|export/.test(lower);
  const wantsErrors = /error|issue/.test(lower) || /highlight/.test(lower);
  const wantsLogs = /log|logs/.test(lower) || /give me the logs|can you give me the logs/.test(lower);

  const highlightStart = /highlight.*\b(start|begin)\b|\b(start|begin).*highlight/.test(lower);
  const highlightEnd = /highlight.*\b(end|finish|submit|exit|completed?)\b|\b(end|finish|submit|exit|completed?).*highlight/.test(lower);

  if (highlightStart || highlightEnd) {
    if (!session) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No session loaded. Upload a file or use `issue <code>` first.' });
      return;
    }

    const firstTs = session.knowledge && session.knowledge.firstTimestamp;
    const lastTs = session.knowledge && session.knowledge.lastTimestamp;

    if (highlightStart && !firstTs && !lastTs) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No start/end time could be determined from this log.' });
      return;
    }

    if (highlightStart && firstTs) {
      await say({ thread_ts: message.thread_ts || message.ts, text: `Start time (first record): ${firstTs}` });
      return;
    }

    if (highlightEnd && lastTs) {
      await say({ thread_ts: message.thread_ts || message.ts, text: `End time (last record): ${lastTs}` });
      return;
    }

    if (highlightEnd && !lastTs && firstTs) {
      await say({ thread_ts: message.thread_ts || message.ts, text: `No explicit end marker found; using last record time: ${firstTs}` });
      return;
    }

    return;
  }

  if ((wantsHighlight && (wantsErrors || lower.includes('it'))) || /show errors/.test(lower)) {
    if (!session) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No session loaded. Upload a file or use `issue <code>` first.' });
      return;
    }

    const text = buildErrorHighlights(session.records, session.analysis && session.analysis.errors ? session.analysis.errors : []);
    await say({ thread_ts: message.thread_ts || message.ts, text });

    if (!wantsCsv) return;
  }

  if ((wantsCsv && wantsErrors) || /export errors/.test(lower)) {
    if (!session) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No session loaded. Upload a file or use `issue <code>` first.' });
      return;
    }

    const errors = session.analysis && session.analysis.errors ? session.analysis.errors : [];
    if (!errors.length) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No errors available to export from the current session.' });
      return;
    }

    const csv = buildErrorsCsv(session.records, errors);
    const filename = `${session.loadedFileName || 'session'}-errors.csv`;

    try {
      await uploadCsvWithFallback(app.client, message.channel, csv, filename, `Error export for ${session.loadedFileName || 'session'} (showing ${errors.length} error(s)).`);
      await say({ thread_ts: message.thread_ts || message.ts, text: `CSV with ${errors.length} error row(s) has been uploaded as ${filename}.` });
    } catch (error) {
      await say({ thread_ts: message.thread_ts || message.ts, text: `Failed to upload error CSV: ${error.message}` });
    }

    return;
  }

  if (wantsCsv && wantsLogs) {
    if (!session) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No session loaded. Upload a file or use `issue <code>` first.' });
      return;
    }

    const csv = buildAllLogsCsv(session.records);
    const filename = `${session.loadedFileName || 'session'}-all-logs.csv`;

    try {
      await uploadCsvWithFallback(app.client, message.channel, csv, filename, `Complete log export for ${session.loadedFileName || 'session'}; total rows: ${session.records ? session.records.length : 0}.`);
      await say({ thread_ts: message.thread_ts || message.ts, text: `All log rows CSV has been uploaded as ${filename}.` });
    } catch (error) {
      await say({ thread_ts: message.thread_ts || message.ts, text: `Failed to upload all logs CSV: ${error.message}` });
    }

    return;
  }

  if (wantsLogs && !wantsCsv) {
    if (!session) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No session loaded. Upload a file or use `issue <code>` first.' });
      return;
    }

    const count = session.records ? session.records.length : 0;
    await say({ thread_ts: message.thread_ts || message.ts, text: `Loaded ${count} log row(s) from this session. Use 'download logs' to get a CSV file.` });
    return;
  }

  if (lower === 'export errors' || lower === 'download errors') {
    if (!session) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No session loaded. Upload a file or use `issue <code>` first.' });
      return;
    }

    const errors = session.analysis && session.analysis.errors ? session.analysis.errors : [];
    if (!errors.length) {
      await say({ thread_ts: message.thread_ts || message.ts, text: 'No errors available to export from the current session.' });
      return;
    }

    const csv = buildErrorsCsv(session.records, errors);
    const filename = `${session.loadedFileName || 'session'}-errors.csv`;

    try {
      await app.client.files.upload({
        channel: message.channel,
        file: Buffer.from(csv, 'utf-8'),
        filename,
        filetype: 'csv',
        initial_comment: `Error export for ${session.loadedFileName || 'session'} (showing ${errors.length} error(s)).`
      });

      await say({ thread_ts: message.thread_ts || message.ts, text: `CSV with ${errors.length} error row(s) has been uploaded as ${filename}.` });
    } catch (error) {
      await say({ thread_ts: message.thread_ts || message.ts, text: `Failed to upload error CSV: ${error.message}` });
    }

    return;
  }


  if (lower === 'what can you do' || lower === 'what can you do?') {
    await say({
      thread_ts: message.thread_ts || message.ts,
      text: [
        '*I can help you analyze CIL log files and answer questions from them.*',
        '1. Upload a file (`.xls`, `.xlsx`, `.log`, `.txt`, `.csv`).',
        '2. I summarize time loss, errors, and sections attempted automatically.',
        '3. Ask questions like:',
        '   - Was there any time loss?',
        '   - Were there technical issues?',
        '   - How many sections did candidate attempt?',
        '   - Give a non-technical summary',
        '4. Say `reset` to clear session and load another file.'
      ].join('\n')
    });
    return;
  }

  let issueCode = null;
  let issueMatch = cleaned.match(/^(?:issue|load issue|confirmation code|confirm)\s+([A-Za-z0-9_-]+)$/i);
  if (issueMatch) {
    issueCode = issueMatch[1];
  } else if (/^[0-9]{10,}$/.test(cleaned)) {
    // Direct numeric input interpreted as confirmation code for convenience.
    issueCode = cleaned;
  }

  if (issueCode) {
    const allowIssue = String(process.env.ALLOW_ISSUE_SCRIPT || 'false').toLowerCase() === 'true';

    if (!allowIssue) {
      await say({
        thread_ts: message.thread_ts || message.ts,
        text: 'Issue script execution is disabled. Set ALLOW_ISSUE_SCRIPT=true in env to enable.'
      });
      return;
    }

    await say({
      thread_ts: message.thread_ts || message.ts,
      text: `Running issue analysis for code *${issueCode}*... (this may take a few seconds)`
    });

    try {
      const scriptOutput = await runIssueScript(issueCode);
      let issueResult;

      try {
        issueResult = JSON.parse(scriptOutput);
      } catch (parseError) {
        throw new Error(`Script output is not valid JSON: ${parseError.message}`);
      }

      const rows = Array.isArray(issueResult.Logs) ? issueResult.Logs : [];
      if (rows.length === 0) {
        await say({
          thread_ts: message.thread_ts || message.ts,
          text: `Issue *${issueCode}* returned no log rows (confirmation code may be invalid or no results).`
        });
        return;
      }

      const logText = rows
        .map((row) => {
          const timestamp = row.TimeStamp || row.timestamp || '';
          const description = row.Description || row.description || '';
          const data = row.Data || row.data || '';
          return [timestamp, description, data].filter(Boolean).join(' | ');
        })
        .join('\n');

      const records = parseTextToRecords(logText);
      const analysis = analyzeRecordsDeterministic(records, `issue:${issueCode}`);
      const knowledge = buildKnowledge({ sourceName: `issue:${issueCode}`, records, analysis });

      setSession(message, {
        knowledge,
        analysis,
        records,
        loadedIssueCode: issueCode,
        loadedAt: new Date().toISOString()
      });

      await say({
        thread_ts: message.thread_ts || message.ts,
        text: [
          `Issue code *${issueCode}* loaded with *${rows.length}* row(s).`,
          `Target DB: *${issueResult.TargetDatabase || 'unknown'}*, Client code: *${issueResult.ClientCode || 'unknown'}*`,
          `Severity: *${analysis.businessReport?.severity || 'Unknown'}*`,
          '',
          `Technical summary: ${analysis.businessReport?.executiveSummary || analysis.nonTechnicalSummary || 'No summary available.'}`,
          '',
          'I am now ready to answer your follow-up questions about this log (e.g. `Was there any time loss?`).',
          'Type `reset` to clear and load another issue code.'
        ].join('\n')
      });
    } catch (error) {
      await say({
        thread_ts: message.thread_ts || message.ts,
        text: `Failed to run issue script for ${issueCode}: ${error.message}`
      });
    }

    return;
  }

  if (['hi', 'hello', 'hey', 'welcome', 'start'].includes(lower)) {
    await say({
      thread_ts: message.thread_ts || message.ts,
      text: [
        '👋 Welcome to the CIL Log Analysis Bot!',
        '- Upload a supported file first (`.xls`, `.xlsx`, `.log`, `.txt`, `.csv`).',
        '- Then either ask, "What can you do?" or ask a direct analysis question.',
        '- You can also type `help` for usage examples.'
      ].join('\n')
    });
    return;
  }

  if (lower === 'help') {
    await say({
      thread_ts: message.thread_ts || message.ts,
      text: [
        'Upload a CIL file first (`.xls`, `.xlsx`, `.log`, `.txt`, `.csv`).',
        'Then ask questions like:',
        '- Was there any time loss?',
        '- Were there technical issues?',
        '- How many sections did candidate attempt?',
        '- Give a non-technical summary',
        'Say `reset` to clear current session.'
      ].join('\n')
    });
    return;
  }

  if (!session) {
    await say({
      thread_ts: message.thread_ts || message.ts,
      text: 'Please upload a CIL file first. After that, I can answer questions about time loss, technical issues, and sections attempted.'
    });
    return;
  }

  const answer = answerQuestion(cleaned, session.knowledge);
  if (answer === '__RESET_SESSION__') {
    clearSession(message);
    await say({
      thread_ts: message.thread_ts || message.ts,
      text: 'Session cleared. Upload a new CIL file to start again.'
    });
    return;
  }

  await say({
    thread_ts: message.thread_ts || message.ts,
    text: answer,
    blocks: buildAnswerBlocks(answer)
  });
}

function createSlackApp() {
  const useSocketMode = String(process.env.USE_SOCKET_MODE || 'true').toLowerCase() === 'true';

  const app = new App({
    token: process.env.SLACK_BOT_TOKEN,
    signingSecret: process.env.SLACK_SIGNING_SECRET,
    socketMode: useSocketMode,
    appToken: useSocketMode ? process.env.SLACK_APP_TOKEN : undefined,
    port: Number(process.env.PORT || 3000)
  });

  app.message(async ({ message, say }) => {
    if (message.subtype === 'bot_message') return;

    const handledFiles = await processFiles({ app, message, say });
    if (handledFiles) return;

    await processTextMessage({ app, message, say });
  });

  app.command('/analyze-log', async ({ ack, command, respond }) => {
    await ack();

    const text = String(command.text || '').trim();
    if (!text) {
      await respond('Upload a CIL file in channel/DM and then ask your question directly in chat.');
      return;
    }

    await respond({
      response_type: 'ephemeral',
      text: 'Use conversational mode: upload a CIL file first, then ask this question in the same thread/channel.'
    });
  });

  return app;
}

module.exports = {
  createSlackApp
};
