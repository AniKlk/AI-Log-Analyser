const { App } = require('@slack/bolt');
const {
  parseWorkbookBuffer,
  parseTextToRecords,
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

async function processTextMessage({ message, say }) {
  const cleaned = sanitizeText(message.text);
  if (!cleaned) return;

  const lower = cleaned.toLowerCase();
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

  const session = getSession(message);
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

    await processTextMessage({ message, say });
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
