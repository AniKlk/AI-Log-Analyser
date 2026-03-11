const { ActivityHandler, CardFactory, MessageFactory } = require('botbuilder');
const {
  analyzeBuffer,
  analyzeText,
  analyzeRecords,
  parseTextToRecords,
  buildAdaptiveCard,
  buildSummaryText
} = require('./logAnalyzer');
const { execFile } = require('child_process');

const sessionStore = new Map();

function sessionKey(context) {
  const conversation = (context.activity.conversation && context.activity.conversation.id) || 'unknown-conversation';
  const user = (context.activity.from && context.activity.from.id) || 'unknown-user';
  return `${conversation}:${user}`;
}

function getSession(context) {
  return sessionStore.get(sessionKey(context));
}

function setSession(context, session) {
  sessionStore.set(sessionKey(context), session);
}

function clearSession(context) {
  sessionStore.delete(sessionKey(context));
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

function buildErrorHighlights(records, errors) {
  if (!errors || !errors.length) return 'No errors found in the loaded log.';

  const lines = errors.slice(0, 10).map((e, idx) => {
    const trimmed = String(e.message || '').replace(/\s+/g, ' ').trim();
    return `${idx + 1}. line ${e.line || '?'} @${e.timestamp || 'N/A'}: ${trimmed}`;
  });

  return `Detected ${errors.length} error event(s) in log. Top matches:\n${lines.join('\n')}`;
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

function buildErrorsCsv(records, errors) {
  const header = 'line,timestamp,message';
  const rows = (errors || []).map((e) => {
    const line = e.line || '';
    const timestamp = e.timestamp || '';
    const message = String(e.message || '').replace(/"/g, '""');
    return `${line},${timestamp},"${message}"`;
  });

  return [header, ...rows].join('\n');
}


class LogAnalysisBot extends ActivityHandler {
  constructor() {
    super();

    this.onMessage(async (context, next) => {
      const text = (context.activity.text || '').trim();
      const attachments = context.activity.attachments || [];

      if (attachments.length > 0) {
        await this.handleAttachments(context, attachments);
      } else if (text) {
        await this.handleText(context, text);
      } else {
        await context.sendActivity('Send a log file (`.txt`, `.log`, `.csv`, `.xls`, `.xlsx`) or paste log text to analyze.');
      }

      await next();
    });

    this.onMembersAdded(async (context, next) => {
      for (const member of context.activity.membersAdded || []) {
        if (member.id !== context.activity.recipient.id) {
          await context.sendActivity(
            'Upload a CIL log file (`.xls`, `.xlsx`, `.log`, `.txt`, `.csv`) or paste raw logs. I will calculate time loss and detect errors.'
          );
        }
      }

      await next();
    });
  }

  async handleText(context, text) {
    const normalized = text.trim();
    const lower = normalized.toLowerCase();

    const session = getSession(context);

    if (lower === 'help' || lower === 'what can you do') {
      await context.sendActivity([
        'I can analyze CIL logs and answer questions. Supported commands:',
        '- Upload a log file or paste log text',
        '- analyze <log text>',
        '- issue <confirmation code> (requires ISSUE_SCRIPT_PATH + ALLOW_ISSUE_SCRIPT=true)',
        '- highlight start time / highlight end time',
        '- was there any time loss?',
        '- download logs (CSV text output, may be large)',
        '- export errors'
      ].join('\n'));
      return;
    }

    let issueCode = null;
    let issueMatch = normalized.match(/^(?:issue|load issue|confirmation code|confirm)\s+([A-Za-z0-9_-]+)$/i);
    if (issueMatch) {
      issueCode = issueMatch[1];
    } else if (/^[0-9]{10,}$/.test(normalized)) {
      issueCode = normalized;
    }

    if (issueCode) {
      const allowIssue = String(process.env.ALLOW_ISSUE_SCRIPT || 'false').toLowerCase() === 'true';
      if (!allowIssue) {
        await context.sendActivity('Issue script execution is disabled. Set ALLOW_ISSUE_SCRIPT=true in env to enable.');
        return;
      }

      await context.sendActivity(`Running issue analysis for code ${issueCode}...`);
      try {
        const scriptOutput = await runIssueScript(issueCode);
        let issueResult;
        try {
          issueResult = JSON.parse(scriptOutput);
        } catch (parseError) {
          throw new Error(`Script output is not valid JSON: ${parseError.message}`);
        }

        const rows = Array.isArray(issueResult.Logs) ? issueResult.Logs : [];
        if (!rows.length) {
          await context.sendActivity(`Issue ${issueCode} returned no log rows.`);
          return;
        }

        const logText = rows.map((row) => {
          const timestamp = row.TimeStamp || row.timestamp || '';
          const description = row.Description || row.description || '';
          const data = row.Data || row.data || '';
          return [timestamp, description, data].filter(Boolean).join(' | ');
        }).join('\n');

        const records = parseTextToRecords(logText);
        const analysis = analyzeRecords(records, `issue:${issueCode}`);
        const knowledge = analysis;

        setSession(context, { knowledge, analysis, records, loadedIssueCode: issueCode, loadedAt: new Date().toISOString() });

        await context.sendActivity(`Issue ${issueCode} loaded with ${rows.length} rows. Last log time: ${knowledge.lastTimestamp}.`);
      } catch (error) {
        await context.sendActivity(`Failed to run issue script for ${issueCode}: ${error.message}`);
      }
      return;
    }

    if (/highlight.*\b(start|begin)\b/.test(lower)) {
      if (!session) {
        await context.sendActivity('Please upload a CIL file or issue code first.');
        return;
      }
      if (session.knowledge && session.knowledge.firstTimestamp) {
        await context.sendActivity(`Start time (first record): ${session.knowledge.firstTimestamp}`);
      } else {
        await context.sendActivity('Start time not available in the loaded log.');
      }
      return;
    }

    if (/highlight.*\b(end|finish|submit|exit|completed?)\b/.test(lower)) {
      if (!session) {
        await context.sendActivity('Please upload a CIL file or issue code first.');
        return;
      }
      if (session.knowledge && session.knowledge.lastTimestamp) {
        await context.sendActivity(`End time (last record): ${session.knowledge.lastTimestamp}`);
      } else {
        await context.sendActivity('End time not available in the loaded log.');
      }
      return;
    }

    if (/download logs/.test(lower) || /export logs/.test(lower)) {
      if (!session || !session.records) {
        await context.sendActivity('No session loaded to export logs.');
        return;
      }
      const csv = buildAllLogsCsv(session.records);
      await context.sendActivity(`Log CSV output (first 30 lines):\n${csv.split('\n').slice(0, 30).join('\n')}\n...`);
      return;
    }

    if (/export errors/.test(lower) || /download errors/.test(lower)) {
      if (!session || !session.analysis) {
        await context.sendActivity('No session loaded to export errors.');
        return;
      }
      const errors = session.analysis.errors || [];
      if (!errors.length) {
        await context.sendActivity('No errors found in current session.');
        return;
      }
      const csv = buildErrorsCsv(session.records, errors);
      await context.sendActivity(`Error CSV output (first 30 lines):\n${csv.split('\n').slice(0, 30).join('\n')}\n...`);
      return;
    }

    if (/time loss/.test(lower)) {
      if (!session || !session.knowledge) {
        await context.sendActivity('Please upload a CIL file or issue code first.');
        return;
      }
      const answer = session.knowledge.totalTimeLossSeconds > 0
        ? `Yes: ${session.knowledge.totalTimeLoss}`
        : 'No time loss detected.';
      await context.sendActivity(answer);
      return;
    }

    const body = lower.startsWith('analyze ') ? normalized.slice(8).trim() : normalized;
    const result = analyzeText(body, 'chat-message');
    setSession(context, { knowledge: result, analysis: result, records: [] });
    await this.sendAnalysis(context, result);
  }

  async handleAttachments(context, attachments) {
    let successCount = 0;

    for (const attachment of attachments) {
      try {
        const { name, buffer } = await this.downloadAttachment(attachment);
        const result = analyzeBuffer(buffer, name);
        await this.sendAnalysis(context, result);
        successCount += 1;
      } catch (error) {
        await context.sendActivity(`Could not analyze attachment \`${attachment.name || 'unknown'}\`: ${error.message}`);
      }
    }

    if (successCount === 0) {
      await context.sendActivity(
        'No attachment could be analyzed. For Teams file uploads, ensure the file is uploaded in-chat and not just cloud-linked.'
      );
    }
  }

  async downloadAttachment(attachment) {
    const filename = attachment.name || 'attachment.log';
    const info = attachment.content || {};

    // Teams file messages usually provide downloadUrl in this location.
    const downloadUrl = info.downloadUrl || attachment.contentUrl;
    if (!downloadUrl) {
      throw new Error('Missing download URL in attachment payload.');
    }

    const response = await fetch(downloadUrl);
    if (!response.ok) {
      throw new Error(`Download failed with status ${response.status}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return { name: filename, buffer: Buffer.from(arrayBuffer) };
  }

  async sendAnalysis(context, result) {
    const summary = buildSummaryText(result);
    const card = buildAdaptiveCard(result);

    await context.sendActivity(summary);
    await context.sendActivity(MessageFactory.attachment(CardFactory.adaptiveCard(card)));
  }
}

module.exports.LogAnalysisBot = LogAnalysisBot;
