const {
  parseWorkbookBuffer,
  parseTextToRecords
} = require('./logAnalyzer');

function truncateText(input, max = 220) {
  const text = String(input || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function isPauseStartText(text) {
  return /exam\s*paused|pause\s*exam|scheduled\s+break\s+started|break\s+started/.test(text);
}

function isPauseEndText(text) {
  return /exam\s*resumed|resume\s*exam|scheduled\s+break\s+ended|break\s+ended|resumeexam-resumebutton/.test(text);
}

function isErrorText(text) {
  return /error message:|request name:.*error|connection_fail|exception|fatal|retry attempt failed|timeout|unhandled/.test(text);
}

function selectRelevantRecords(records) {
  const normalized = records.map((r) => ({
    ...r,
    text: `${r.description || ''} ${r.data || ''} ${r.raw || ''}`.toLowerCase()
  }));

  const ranges = [];
  let activeStart = null;
  for (let i = 0; i < normalized.length; i += 1) {
    const t = normalized[i].text;
    if (isPauseStartText(t) && activeStart === null) {
      activeStart = i;
    } else if (isPauseEndText(t) && activeStart !== null) {
      ranges.push([activeStart, i]);
      activeStart = null;
    }
  }
  if (activeStart !== null) {
    ranges.push([activeStart, normalized.length - 1]);
  }

  const indices = new Set();
  const windowPadding = 60;

  for (const [start, end] of ranges) {
    const from = Math.max(0, start - windowPadding);
    const to = Math.min(normalized.length - 1, end + windowPadding);
    for (let i = from; i <= to; i += 1) indices.add(i);
  }

  for (let i = 0; i < normalized.length; i += 1) {
    const t = normalized[i].text;
    if (isErrorText(t) || isPauseStartText(t) || isPauseEndText(t)) {
      indices.add(i);
      if (i > 0) indices.add(i - 1);
      if (i + 1 < normalized.length) indices.add(i + 1);
    }
  }

  if (indices.size === 0) {
    for (let i = 0; i < Math.min(normalized.length, 400); i += 1) indices.add(i);
  }

  // Always keep very light global timeline breadcrumbs.
  const stride = Math.max(1, Math.floor(normalized.length / 80));
  for (let i = 0; i < normalized.length; i += stride) indices.add(i);
  indices.add(normalized.length - 1);

  return Array.from(indices)
    .filter((i) => i >= 0 && i < normalized.length)
    .sort((a, b) => a - b)
    .map((i) => normalized[i]);
}

function serializeRecords(records) {
  return records.map((r) => ({
    line: r.index,
    timestamp: r.timestamp ? r.timestamp.toISOString() : 'N/A',
    description: truncateText(r.description || '', 80),
    data: truncateText(r.data || '', 90)
  }));
}

function fitRecordsToCharBudget(records, maxChars = 65000) {
  const fitted = [];
  let size = 0;
  for (const r of records) {
    const chunk = JSON.stringify(r);
    if (size + chunk.length > maxChars) break;
    fitted.push(r);
    size += chunk.length;
  }
  return fitted;
}

function extractJsonObject(text) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('LLM returned no JSON object.');
  }
  return JSON.parse(match[0]);
}

const CHUNK_SYSTEM_PROMPT = [
  'You are pass-1 of a two-pass CIL log analysis pipeline.',
  'Analyze ONLY the provided chunk events and return JSON.',
  'Compute chunk-local time-loss and errors using the given rule.',
  'Do not include markdown, commentary, or code fences.'
].join(' ');

const MERGE_SYSTEM_PROMPT = [
  'You are pass-2 of a two-pass CIL log analysis pipeline.',
  'Merge chunk analysis JSON objects into one final global report.',
  'Deduplicate overlapping windows/errors by line/timestamp/message.',
  'Return JSON only, matching the requested schema.'
].join(' ');

function normalizeResult(parsed, meta) {
  const totalTimeLossSeconds = Math.max(0, Number(parsed.totalTimeLossSeconds) || 0);
  const totalErrors = Math.max(0, Number(parsed.totalErrors) || 0);

  const windows = Array.isArray(parsed.timeLossWindows) ? parsed.timeLossWindows : [];
  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];

  const nonTechnicalSummary = parsed.nonTechnicalSummary
    || `Summary for non-technical review: found ${formatDuration(totalTimeLossSeconds)} time loss and ${totalErrors} technical error events.`;

  const businessReport = parsed.businessReport || {};

  return {
    sourceName: parsed.sourceName || meta.sourceName,
    totalLines: meta.totalLines,
    totalEvents: meta.totalLines,
    totalErrors,
    totalTimeLossSeconds,
    totalTimeLoss: formatDuration(totalTimeLossSeconds),
    stateBasedTimeLossSeconds: Math.max(0, Number(parsed.stateBasedTimeLossSeconds) || totalTimeLossSeconds),
    valueBasedTimeLossSeconds: Math.max(0, Number(parsed.valueBasedTimeLossSeconds) || 0),
    timeLossWindows: windows.slice(0, 200).map((w) => {
      const seconds = Math.max(0, Number(w.seconds) || 0);
      return {
        start: w.start || 'N/A',
        end: w.end || 'N/A',
        startLine: w.startLine || null,
        endLine: w.endLine || null,
        duration: formatDuration(seconds),
        reason: w.reason || 'llm_detected',
        seconds
      };
    }),
    errors: errors.slice(0, 300).map((e) => ({
      line: Number(e.line) || null,
      timestamp: e.timestamp || 'N/A',
      message: truncateText(e.message || 'No details provided', 300)
    })),
    nonTechnicalSummary,
    businessReport: {
      severity: businessReport.severity || (totalTimeLossSeconds > 0 || totalErrors > 0 ? 'Medium' : 'None'),
      executiveSummary: businessReport.executiveSummary || nonTechnicalSummary,
      candidateImpact: businessReport.candidateImpact || (totalTimeLossSeconds > 0
        ? `Potential candidate impact detected: ${formatDuration(totalTimeLossSeconds)} may have been lost.`
        : 'No candidate time-loss impact detected.'),
      actionNeeded: Array.isArray(businessReport.actionNeeded) && businessReport.actionNeeded.length
        ? businessReport.actionNeeded
        : (totalTimeLossSeconds > 0 || totalErrors > 0
            ? ['Review highlighted windows and error events.']
            : ['No immediate remediation required. Keep as audit evidence.']),
      topTimeLossFindings: Array.isArray(businessReport.topTimeLossFindings) ? businessReport.topTimeLossFindings : [],
      topErrorFindings: Array.isArray(businessReport.topErrorFindings) ? businessReport.topErrorFindings : []
    },
    analysisEngine: 'llm'
  };
}

async function callOpenAIForAnalysis(payload, systemPrompt) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('Missing OPENAI_API_KEY');
  }

  const model = process.env.OPENAI_MODEL || 'gpt-4.1';
  const endpoint = process.env.OPENAI_RESPONSES_URL || 'https://api.openai.com/v1/responses';

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      input: [
        {
          role: 'system',
          content: [
            {
              type: 'input_text',
              text: systemPrompt
            }
          ]
        },
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: JSON.stringify(payload)
            }
          ]
        }
      ]
    })
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenAI API error ${response.status}: ${body.slice(0, 300)}`);
  }

  const data = await response.json();
  const text = data.output_text
    || data.output?.map((o) => o.content?.map((c) => c.text).join('')).join('\n')
    || '';

  return extractJsonObject(text);
}

function splitIntoChunks(records, maxChunkChars = 18000, maxItems = 130) {
  const chunks = [];
  let current = [];
  let size = 0;

  for (const record of records) {
    const serialized = JSON.stringify(record);
    const wouldExceed = current.length >= maxItems || size + serialized.length > maxChunkChars;

    if (wouldExceed && current.length > 0) {
      chunks.push(current);
      current = [];
      size = 0;
    }

    current.push(record);
    size += serialized.length;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function analyzeWithLLMFromRecords(records, sourceName) {
  const selected = fitRecordsToCharBudget(selectRelevantRecords(records), 220000);
  const serializedEvents = serializeRecords(selected);
  const eventChunks = splitIntoChunks(serializedEvents);

  const schema = {
    sourceName: 'string',
    totalErrors: 'number',
    totalTimeLossSeconds: 'number',
    stateBasedTimeLossSeconds: 'number',
    valueBasedTimeLossSeconds: 'number',
    timeLossWindows: [
      {
        start: 'ISO timestamp',
        end: 'ISO timestamp',
        startLine: 'number',
        endLine: 'number',
        seconds: 'number',
        reason: 'string'
      }
    ],
    errors: [
      {
        line: 'number',
        timestamp: 'ISO timestamp',
        message: 'string'
      }
    ],
    nonTechnicalSummary: 'string',
    businessReport: {
      severity: 'None|Low|Medium|High',
      executiveSummary: 'string',
      candidateImpact: 'string',
      actionNeeded: ['string'],
      topTimeLossFindings: [{ lineRange: 'string', timestampRange: 'string', duration: 'string' }],
      topErrorFindings: [{ line: 'number', timestamp: 'string', message: 'string' }]
    }
  };

  const chunkAnalyses = [];
  for (let i = 0; i < eventChunks.length; i += 1) {
    const payload = {
      pass: 'chunk',
      sourceName,
      chunkIndex: i + 1,
      chunkCount: eventChunks.length,
      totalLines: records.length,
      chunkLineCount: eventChunks[i].length,
      instructions: {
        timeLossRule: 'Timer running while paused/break is active counts as time loss.',
        outputSchema: schema
      },
      events: eventChunks[i]
    };
    const parsedChunk = await callOpenAIForAnalysis(payload, CHUNK_SYSTEM_PROMPT);
    chunkAnalyses.push(parsedChunk);
  }

  const finalParsed = chunkAnalyses.length === 1
    ? chunkAnalyses[0]
    : await callOpenAIForAnalysis(
      {
        pass: 'merge',
        sourceName,
        totalLines: records.length,
        chunkCount: chunkAnalyses.length,
        instructions: {
          dedupeRule: 'Deduplicate by line+timestamp+message for errors and by start/end lines for windows.',
          outputSchema: schema
        },
        chunkAnalyses
      },
      MERGE_SYSTEM_PROMPT
    );

  const normalized = normalizeResult(finalParsed, {
    sourceName,
    totalLines: records.length
  });
  normalized.analysisEngine = `llm-2pass(${chunkAnalyses.length} chunks)`;
  return normalized;
}

async function analyzeBufferWithLLM(buffer, filename) {
  const lower = String(filename || '').toLowerCase();
  const records = lower.endsWith('.xls') || lower.endsWith('.xlsx')
    ? parseWorkbookBuffer(buffer)
    : parseTextToRecords(buffer.toString('utf-8'));

  return analyzeWithLLMFromRecords(records, filename || 'attachment');
}

async function analyzeTextWithLLM(text, sourceName = 'slack-message') {
  const records = parseTextToRecords(text || '');
  return analyzeWithLLMFromRecords(records, sourceName);
}

module.exports = {
  analyzeBufferWithLLM,
  analyzeTextWithLLM
};
