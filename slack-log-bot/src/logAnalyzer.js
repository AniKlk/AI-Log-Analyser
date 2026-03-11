const XLSX = require('xlsx');

const TIMESTAMP_PATTERNS = [
  /\/Date\(\d+\)\//,
  /\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/,
  /\b\d{2}[/-]\d{2}[/-]\d{4}[ T]\d{2}:\d{2}:\d{2}\b/,
  /\b\d{2}:\d{2}:\d{2}\b/
];

function cleanDataTag(value) {
  if (!value) return '';
  return String(value).replace(/<\/?data>/gi, '').trim();
}

function parseDateCandidate(raw, fallbackDate) {
  if (!raw) return null;

  const str = String(raw).trim();

  // Supports /Date(1234567890)/ style timestamps from some JSON sources.
  const msMatch = str.match(/\/Date\((\d+)\)\//);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (!Number.isNaN(ms)) {
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d;
    }
  }

  const direct = new Date(str);
  if (!Number.isNaN(direct.getTime())) return direct;

  const timeOnly = str.match(/^(\d{2}):(\d{2}):(\d{2})$/);
  if (timeOnly && fallbackDate) {
    const date = new Date(fallbackDate);
    date.setHours(Number(timeOnly[1]), Number(timeOnly[2]), Number(timeOnly[3]), 0);
    return date;
  }

  return null;
}

function extractTimestampFromString(input, fallbackDate) {
  const text = String(input || '');
  for (const pattern of TIMESTAMP_PATTERNS) {
    const match = text.match(pattern);
    if (!match) continue;

    const timestamp = parseDateCandidate(match[0], fallbackDate);
    if (timestamp) return timestamp;
  }

  return null;
}

function toRecord(row, index, fallbackDate) {
  const timestamp = extractTimestampFromString(row.TimeStamp, fallbackDate)
    || extractTimestampFromString(row.timestamp, fallbackDate)
    || extractTimestampFromString(row.message, fallbackDate)
    || extractTimestampFromString(row.raw, fallbackDate);

  const description = String(row.Description || row.description || '').trim();
  const data = cleanDataTag(row.Data || row.data || '');
  const raw = String(row.raw || row.message || [row.TimeStamp, description, data].filter(Boolean).join(' | ')).trim();

  return {
    index,
    timestamp,
    description,
    data,
    raw
  };
}

function parseWorkbookBuffer(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const records = [];
  let fallbackDate = new Date();

  for (const sheetName of workbook.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });
    for (const row of rows) {
      const record = toRecord(row, records.length + 1, fallbackDate);
      if (record.timestamp) fallbackDate = record.timestamp;
      records.push(record);
    }
  }

  return records;
}

function parseTextToRecords(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const records = [];
  let fallbackDate = new Date();

  for (const line of lines) {
    const record = toRecord({ raw: line, message: line, data: line }, records.length + 1, fallbackDate);
    if (record.timestamp) fallbackDate = record.timestamp;
    records.push(record);
  }

  return records;
}

function extractTimerSnapshot(record) {
  const source = `${record.description} ${record.data}`;

  let match = source.match(/@TestPhase:([^@]+)@TestPhaseRemainingTime=(-?\d+)/i);
  if (match) {
    const phase = match[1].trim().toLowerCase();
    return {
      key: `testphase:${phase}`,
      type: 'testphase',
      id: phase,
      remainingMs: Number(match[2])
    };
  }

  match = source.match(/Section:@Id=([^@]+)@SectionRemainingTime=(-?\d+)/i);
  if (match) {
    const id = match[1].trim();
    return {
      key: `section:${id}`,
      type: 'section',
      id,
      remainingMs: Number(match[2])
    };
  }

  match = source.match(/SurveySection:@Id=([^@]+)@SurveySectionRemainingTime=(-?\d+)/i);
  if (match) {
    const id = match[1].trim();
    return {
      key: `survey_section:${id}`,
      type: 'survey_section',
      id,
      remainingMs: Number(match[2])
    };
  }

  return null;
}

function getTimerKeyFromDescription(record) {
  const text = `${record.description} ${record.data}`.toLowerCase();
  const snapshot = extractTimerSnapshot(record);
  if (snapshot) return snapshot.key;

  if (text.includes('intro timer')) return 'testphase:intro';
  if (text.includes('section timer')) return 'section:unknown';
  if (text.includes('survey section timer')) return 'survey_section:unknown';
  return null;
}

function isOperationalError(record) {
  const description = String(record.description || '').toLowerCase();
  const data = String(record.data || '').toLowerCase();
  const raw = String(record.raw || '').toLowerCase();

  const ignoredDescriptions = [
    'essay answer key logging'
  ];
  if (ignoredDescriptions.some((token) => description.includes(token))) {
    return false;
  }

  const descriptionSignals = [
    /\berror\b/,
    /\bfailed\b/,
    /\bfailure\b/,
    /\bexception\b/,
    /\bfatal\b/,
    /\bretry\b/,
    /\btimeout\b/,
    /\bdisconnect/,
    /\bnetwork\b/
  ];

  if (descriptionSignals.some((pattern) => pattern.test(description))) {
    return true;
  }

  const dataSignals = [
    /\berror message:/,
    /\bconnection_fail\b/,
    /\brequest name:.*\berror\b/,
    /\bexception\b/,
    /\bstack\s*trace\b/,
    /\bfatal\b/,
    /\bhttp\s*5\d\d\b/,
    /\btimeout\b/
  ];

  if (dataSignals.some((pattern) => pattern.test(data))) {
    return true;
  }

  if (/\b(unhandled|crash|terminated unexpectedly)\b/.test(raw)) {
    return true;
  }

  return false;
}

function classifyEvent(record) {
  const text = `${record.description} ${record.data} ${record.raw}`.toLowerCase();

  if (
    /\b(exam\s*paused|pause\s*exam|exam\s*pause|scheduled\s+break\s+started|break\s+started)\b/.test(text)
  ) {
    return 'exam_paused';
  }

  if (
    /\b(exam\s*resumed|resume\s*exam|exam\s*resume|scheduled\s+break\s+ended|break\s+ended)\b/.test(text)
    || text.includes('resumeexam-resumebutton')
  ) {
    return 'exam_resumed';
  }

  if (/\b(section\s*timer\s*started|intro\s*timer\s*started|survey\s*section\s*timer\s*started)\b/.test(text)) {
    return 'timer_started';
  }

  if (/\b(section\s*timer\s*stopped|intro\s*timer\s*stopped|survey\s*section\s*timer\s*stopped)\b/.test(text)) {
    return 'timer_stopped';
  }

  if (isOperationalError(record)) {
    return 'error';
  }

  return 'other';
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function truncateText(input, max = 180) {
  const text = String(input || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}

function computeSeverity(result) {
  if (result.totalTimeLossSeconds >= 300 || result.totalErrors >= 20) return 'High';
  if (result.totalTimeLossSeconds >= 60 || result.totalErrors >= 5) return 'Medium';
  if (result.totalTimeLossSeconds > 0 || result.totalErrors > 0) return 'Low';
  return 'None';
}

function buildNonTechnicalSummary(result) {
  if (result.totalTimeLossSeconds <= 0 && result.totalErrors <= 0) {
    return 'Good news: no lost time or technical errors were found in this log.';
  }

  const parts = [];
  if (result.totalTimeLossSeconds > 0) {
    parts.push(`we found about ${result.totalTimeLoss} of lost exam time`);
  }

  if (result.totalErrors > 0) {
    parts.push(`we found ${result.totalErrors} technical error event${result.totalErrors === 1 ? '' : 's'}`);
  }

  return `Summary for non-technical review: ${parts.join(' and ')}.`;
}

function buildBusinessReport(result) {
  const severity = computeSeverity(result);
  const impactfulWindows = result.timeLossWindows
    .filter((w) => w.seconds >= 1)
    .slice(0, 3)
    .map((w) => ({
      lineRange: `lines ${w.startLine || '?'}-${w.endLine || '?'}`,
      timestampRange: `${w.start.toISOString()} -> ${w.end.toISOString()}`,
      duration: formatDuration(w.seconds)
    }));

  const topErrors = result.errors.slice(0, 3).map((e) => ({
    line: e.index,
    timestamp: e.timestamp ? e.timestamp.toISOString() : 'N/A',
    message: truncateText([e.description, e.data].filter(Boolean).join(' | ') || e.raw)
  }));

  const candidateImpact =
    result.totalTimeLossSeconds > 0
      ? `Potential candidate impact detected: ${result.totalTimeLoss} exam time may have been lost during pause/break periods.`
      : 'No candidate time-loss impact detected from pause/break handling.';

  const actionNeeded = [];
  if (result.totalTimeLossSeconds > 0) {
    actionNeeded.push('Review highlighted pause/break windows and verify whether section timers should have been stopped.');
  }
  if (result.totalErrors > 0) {
    actionNeeded.push('Review error events to confirm whether they were transient network retries or user-visible failures.');
  }
  if (!actionNeeded.length) {
    actionNeeded.push('No immediate remediation required. Keep this log as audit evidence.');
  }

  return {
    severity,
    executiveSummary: buildNonTechnicalSummary(result),
    candidateImpact,
    actionNeeded,
    topTimeLossFindings: impactfulWindows,
    topErrorFindings: topErrors
  };
}

function cloneMap(map) {
  return new Map(Array.from(map.entries()));
}

function analyzeRecords(records, sourceName = 'logs') {
  const events = records.map((record) => ({
    ...record,
    eventType: classifyEvent(record),
    timerSnapshot: extractTimerSnapshot(record),
    timerKey: getTimerKeyFromDescription(record)
  }));

  const errors = events.filter((e) => e.eventType === 'error');

  let pauseActive = false;
  let prevTimestamp = null;
  let prevEvent = null;
  let stateLossMs = 0;

  const runningSectionTimers = new Set();
  const latestSnapshots = new Map();
  let pauseStartSnapshots = null;
  let valueLossMs = 0;

  let activeLossWindowStart = null;
  let activeLossWindowStartLine = null;
  const windows = [];

  function closeActiveWindow(endTimestamp, endLine, reason) {
    if (!activeLossWindowStart || !endTimestamp) return;
    if (endTimestamp <= activeLossWindowStart) {
      activeLossWindowStart = null;
      activeLossWindowStartLine = null;
      return;
    }

    const seconds = (endTimestamp.getTime() - activeLossWindowStart.getTime()) / 1000;
    windows.push({
      start: activeLossWindowStart,
      end: endTimestamp,
      startLine: activeLossWindowStartLine,
      endLine,
      seconds,
      reason
    });
    activeLossWindowStart = null;
    activeLossWindowStartLine = null;
  }

  for (const event of events) {
    const ts = event.timestamp;

    if (ts && prevTimestamp && pauseActive && runningSectionTimers.size > 0 && ts > prevTimestamp) {
      stateLossMs += ts.getTime() - prevTimestamp.getTime();
      if (!activeLossWindowStart) {
        activeLossWindowStart = prevTimestamp;
        activeLossWindowStartLine = prevEvent ? prevEvent.index : null;
      }
    } else if (activeLossWindowStart && prevTimestamp) {
      closeActiveWindow(prevTimestamp, prevEvent ? prevEvent.index : null, 'timer_stopped_or_pause_ended');
    }

    if (event.timerSnapshot) {
      latestSnapshots.set(event.timerSnapshot.key, event.timerSnapshot.remainingMs);
    }

    if (event.eventType === 'timer_started' && event.timerKey) {
      runningSectionTimers.add(event.timerKey);
    }

    if (event.eventType === 'timer_stopped' && event.timerKey) {
      runningSectionTimers.delete(event.timerKey);
    }

    if (event.eventType === 'exam_paused') {
      pauseActive = true;
      pauseStartSnapshots = cloneMap(latestSnapshots);
      if (runningSectionTimers.size > 0 && ts) {
        activeLossWindowStart = ts;
        activeLossWindowStartLine = event.index;
      }
    }

    if (event.eventType === 'exam_resumed') {
      if (pauseActive && pauseStartSnapshots) {
        for (const [key, startValue] of pauseStartSnapshots.entries()) {
          const endValue = latestSnapshots.get(key);
          if (typeof endValue === 'number' && endValue < startValue) {
            valueLossMs += startValue - endValue;
          }
        }
      }

      pauseActive = false;
      pauseStartSnapshots = null;

      if (ts) {
        closeActiveWindow(ts, event.index, 'pause_ended');
      }
    }

    if (ts) prevTimestamp = ts;
    prevEvent = event;
  }

  if (activeLossWindowStart && prevTimestamp) {
    closeActiveWindow(prevTimestamp, prevEvent ? prevEvent.index : null, 'file_ended_while_active');
  }

  const totalLossMs = Math.max(stateLossMs, valueLossMs);
  const nonTechnicalSummary = buildNonTechnicalSummary({
    totalTimeLossSeconds: totalLossMs / 1000,
    totalErrors: errors.length,
    totalTimeLoss: formatDuration(totalLossMs / 1000)
  });
  const businessReport = buildBusinessReport({
    totalTimeLossSeconds: totalLossMs / 1000,
    totalErrors: errors.length,
    totalTimeLoss: formatDuration(totalLossMs / 1000),
    timeLossWindows: windows,
    errors
  });

  return {
    sourceName,
    totalLines: events.length,
    totalEvents: events.length,
    totalErrors: errors.length,
    totalTimeLossSeconds: totalLossMs / 1000,
    totalTimeLoss: formatDuration(totalLossMs / 1000),
    stateBasedTimeLossSeconds: stateLossMs / 1000,
    valueBasedTimeLossSeconds: valueLossMs / 1000,
    timeLossWindows: windows.map((w) => ({
      start: w.start.toISOString(),
      end: w.end.toISOString(),
      startLine: w.startLine,
      endLine: w.endLine,
      duration: formatDuration(w.seconds),
      reason: w.reason
    })),
    errors: errors.map((e) => ({
      line: e.index,
      timestamp: e.timestamp ? e.timestamp.toISOString() : 'N/A',
      message: [e.description, e.data].filter(Boolean).join(' | ') || e.raw
    })),
    nonTechnicalSummary,
    businessReport
  };
}

function analyzeBuffer(buffer, filename) {
  const lower = String(filename || '').toLowerCase();
  const records = lower.endsWith('.xls') || lower.endsWith('.xlsx')
    ? parseWorkbookBuffer(buffer)
    : parseTextToRecords(buffer.toString('utf-8'));

  return analyzeRecords(records, filename || 'attachment');
}

function analyzeText(text, sourceName = 'pasted-text') {
  const records = parseTextToRecords(text || '');
  return analyzeRecords(records, sourceName);
}

function buildSummaryText(result) {
  const errorPreview = result.errors
    .slice(0, 5)
    .map((e) => `- [line ${e.line}] ${e.message}`)
    .join('\n');

  const lossHighlights = result.timeLossWindows
    .slice(0, 5)
    .map((w) => `- line ${w.startLine || '?'} to ${w.endLine || '?'} | ${w.duration} | ${w.start} -> ${w.end}`)
    .join('\n');

  const businessLossHighlights = result.businessReport.topTimeLossFindings
    .map((f) => `- ${f.lineRange} | ${f.duration} | ${f.timestampRange}`)
    .join('\n');

  const businessErrorHighlights = result.businessReport.topErrorFindings
    .map((f) => `- line ${f.line} (${f.timestamp}) | ${f.message}`)
    .join('\n');

  return [
    `Log analysis for: ${result.sourceName}`,
    `Severity: ${result.businessReport.severity}`,
    `Executive summary: ${result.businessReport.executiveSummary}`,
    `Candidate impact: ${result.businessReport.candidateImpact}`,
    'Action needed:',
    ...result.businessReport.actionNeeded.map((item) => `- ${item}`),
    '',
    `Lines processed: ${result.totalLines}`,
    `Detected errors: ${result.totalErrors}`,
    `Time loss: ${result.totalTimeLoss} (${Math.round(result.totalTimeLossSeconds)} sec)`,
    `State-based pause loss: ${formatDuration(result.stateBasedTimeLossSeconds)} (${Math.round(result.stateBasedTimeLossSeconds)} sec)`,
    `Remaining-time loss: ${formatDuration(result.valueBasedTimeLossSeconds)} (${Math.round(result.valueBasedTimeLossSeconds)} sec)`,
    '',
    'Top errors:',
    errorPreview || '- None found',
    '',
    result.timeLossWindows.length
      ? `Time-loss windows: ${result.timeLossWindows.length}`
      : 'Time-loss windows: 0',
    '',
    'Business highlights: time loss',
    businessLossHighlights || '- None found',
    '',
    'Business highlights: errors',
    businessErrorHighlights || '- None found',
    '',
    'Where time loss was seen:',
    lossHighlights || '- None found',
    '',
    'Where errors were seen:',
    errorPreview || '- None found'
  ].join('\n');
}

function buildAdaptiveCard(result) {
  const facts = [
    { title: 'Source', value: result.sourceName },
    { title: 'Lines', value: String(result.totalLines) },
    { title: 'Errors', value: String(result.totalErrors) },
    { title: 'Time Loss', value: `${result.totalTimeLoss} (${Math.round(result.totalTimeLossSeconds)} sec)` },
    { title: 'State Loss', value: `${formatDuration(result.stateBasedTimeLossSeconds)} (${Math.round(result.stateBasedTimeLossSeconds)} sec)` },
    { title: 'Remaining Loss', value: `${formatDuration(result.valueBasedTimeLossSeconds)} (${Math.round(result.valueBasedTimeLossSeconds)} sec)` },
    { title: 'Loss Windows', value: String(result.timeLossWindows.length) }
  ];

  const lossText = result.timeLossWindows.length
    ? result.timeLossWindows
      .slice(0, 8)
      .map((w, i) => `${i + 1}. ${w.duration} (${w.start} -> ${w.end})`)
      .join('\n')
    : 'No time-loss windows detected.';

  const errorText = result.errors.length
    ? result.errors.slice(0, 8).map((e) => `- [line ${e.line}] ${e.message}`).join('\n')
    : 'No errors detected.';

  return {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body: [
      {
        type: 'TextBlock',
        text: 'Log Analysis Result',
        weight: 'Bolder',
        size: 'Medium'
      },
      {
        type: 'FactSet',
        facts
      },
      {
        type: 'TextBlock',
        text: 'Time-Loss Windows',
        weight: 'Bolder',
        spacing: 'Medium'
      },
      {
        type: 'TextBlock',
        text: lossText,
        wrap: true,
        fontType: 'Monospace'
      },
      {
        type: 'TextBlock',
        text: 'Errors',
        weight: 'Bolder',
        spacing: 'Medium'
      },
      {
        type: 'TextBlock',
        text: errorText,
        wrap: true,
        fontType: 'Monospace'
      }
    ]
  };
}

module.exports = {
  analyzeBuffer,
  analyzeText,
  buildAdaptiveCard,
  buildSummaryText,
  buildNonTechnicalSummary,
  parseWorkbookBuffer,
  parseTextToRecords,
  analyzeRecordsDeterministic: analyzeRecords
};
