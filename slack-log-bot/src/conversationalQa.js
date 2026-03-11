function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function extractSectionIds(records) {
  const started = new Set();
  const seen = new Set();

  for (const r of records) {
    const description = String(r.description || '');
    const data = String(r.data || '');

    const allMatches = data.matchAll(/Section:@Id=([^@\s]+)/gi);
    for (const m of allMatches) {
      const id = String(m[1]).trim();
      if (!id) continue;
      seen.add(id);

      // Treat section timer start as candidate attempted section evidence.
      if (/section timer started/i.test(description)) {
        started.add(id);
      }
    }
  }

  return {
    attemptedIds: Array.from(started).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })),
    observedIds: Array.from(seen).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }))
  };
}

function findLatestTimestamp(records, patterns) {
  let latest = null;

  for (const record of records) {
    const text = `${record.description || ''} ${record.data || ''} ${record.raw || ''}`;
    if (patterns.some((pat) => pat.test(text))) {
      if (record.timestamp && (!latest || record.timestamp > latest)) {
        latest = record.timestamp;
      }
    }
  }

  return latest;
}

function buildKnowledge({ sourceName, records, analysis }) {
  const sections = extractSectionIds(records);
  const attemptedIds = sections.attemptedIds.length ? sections.attemptedIds : sections.observedIds;

  const submittedAt = findLatestTimestamp(records, [/\bsubmitted\b/i, /\bsubmit\b/i]);
  const finishedAt = findLatestTimestamp(records, [/\bexam\s*finished\b/i, /\bfinished\b/i, /\bcomplete\b/i]);
  const exitAt = findLatestTimestamp(records, [/\bexit\b/i, /\bexited\b/i]);

  const timestamps = records
    .map((r) => r.timestamp)
    .filter((ts) => ts instanceof Date && !Number.isNaN(ts.getTime()));

  const firstTimestamp = timestamps.length ? timestamps[0] : null;
  const lastTimestamp = timestamps.length ? timestamps[timestamps.length - 1] : null;

  return {
    sourceName,
    createdAt: new Date().toISOString(),
    totalLines: analysis.totalLines,
    totalTimeLossSeconds: analysis.totalTimeLossSeconds,
    totalTimeLoss: analysis.totalTimeLoss,
    timeLossWindows: analysis.timeLossWindows || [],
    totalErrors: analysis.totalErrors,
    errors: analysis.errors || [],
    sectionAttemptCount: attemptedIds.length,
    sectionIds: attemptedIds,
    submittedAt: submittedAt ? submittedAt.toISOString() : null,
    finishedAt: finishedAt ? finishedAt.toISOString() : null,
    exitAt: exitAt ? exitAt.toISOString() : null,
    firstTimestamp: firstTimestamp ? firstTimestamp.toISOString() : null,
    lastTimestamp: lastTimestamp ? lastTimestamp.toISOString() : null,
    ruleText: 'Time loss is counted when exam is paused/break is active and section timer keeps running until resume/timer stop.'
  };
}

function buildInitialPrompt(knowledge) {
  return [
    `I analyzed \`${knowledge.sourceName}\`.`,
    `What would you like to know?`,
    '',
    'You can ask things like:',
    '- Was there any time loss?',
    '- Were there any technical issues?',
    '- How many sections did candidate attempt?',
    '- Which sections were attempted?',
    '- Give me a non-technical summary',
    '',
    `Current quick facts: time loss ${knowledge.totalTimeLoss}, technical issues ${knowledge.totalErrors}, sections attempted ${knowledge.sectionAttemptCount}.`
  ].join('\n');
}

function answerQuestion(question, knowledge) {
  const q = String(question || '').toLowerCase().trim();

  if (!q) {
    return 'Ask a question about the uploaded CIL log, for example: `Was there any time loss?`';
  }

  if (/\b(reset|clear|forget|new file)\b/.test(q)) {
    return '__RESET_SESSION__';
  }

  if (/\b(rule|how.*time\s*loss|time\s*loss\s*calculation|calculated)\b/.test(q)) {
    return `Time-loss rule used: ${knowledge.ruleText}`;
  }

  if (/\b(time\s*loss|lost\s*time)\b/.test(q)) {
    if (knowledge.totalTimeLossSeconds <= 0) {
      return 'No time loss was detected in this log using the agreed rule.';
    }

    const highlights = knowledge.timeLossWindows
      .slice(0, 5)
      .map((w, i) => `${i + 1}. ${w.duration} (line ${w.startLine || '?'} to ${w.endLine || '?'}, ${w.start} -> ${w.end})`)
      .join('\n');

    return [
      `Yes. Time loss was detected: ${knowledge.totalTimeLoss} (${Math.round(knowledge.totalTimeLossSeconds)} sec).`,
      '',
      'Where it was seen:',
      highlights || '- No detailed windows available'
    ].join('\n');
  }

  if (/\b(technical\s*issue|technical\s*issues|error|errors|failure|failed|exception)\b/.test(q)) {
    if (knowledge.totalErrors <= 0) {
      return 'No technical issues were detected in this log.';
    }

    const top = knowledge.errors
      .slice(0, 5)
      .map((e, i) => `${i + 1}. line ${e.line || '?'} at ${e.timestamp || 'N/A'}: ${e.message}`)
      .join('\n');

    return [
      `Yes. Technical issues were detected: ${knowledge.totalErrors} event(s).`,
      '',
      'Top examples:',
      top
    ].join('\n');
  }

  if (/\b(how many|count|number of).*(section|sections).*(attempt|attempted)\b/.test(q)
    || /\bsections\s*attempted\b/.test(q)) {
    return `Candidate attempted ${knowledge.sectionAttemptCount} section(s).`;
  }

  if (/\b(which|what).*(section|sections).*(attempt|attempted)\b/.test(q)
    || /\bsection ids\b/.test(q)) {
    if (!knowledge.sectionIds.length) {
      return 'No section IDs were confidently detected in this log.';
    }
    return `Attempted section IDs: ${knowledge.sectionIds.join(', ')}`;
  }

  if (/\b(non[- ]technical|simple summary|executive summary|summary)\b/.test(q)) {
    const impact = knowledge.totalTimeLossSeconds > 0
      ? `Potential candidate impact: ${knowledge.totalTimeLoss} of time may have been lost.`
      : 'No candidate time-loss impact detected.';
    const issues = knowledge.totalErrors > 0
      ? `${knowledge.totalErrors} technical issue event(s) were detected.`
      : 'No technical issues were detected.';

    const severity = knowledge.totalTimeLossSeconds >= 300 || knowledge.totalErrors >= 20
      ? 'High'
      : knowledge.totalTimeLossSeconds > 0 || knowledge.totalErrors > 0
        ? 'Medium'
        : 'None';

    return [
      `Severity: ${severity}`,
      impact,
      issues,
      `Sections attempted: ${knowledge.sectionAttemptCount}`
    ].join('\n');
  }

  if (/\b(what\s+time|when).*(finish|submit|exit|exited|completed|end)\b/.test(q)) {
    const responses = [];
    if (knowledge.submittedAt) responses.push(`Candidate submitted at ${knowledge.submittedAt}.`);
    if (knowledge.finishedAt) responses.push(`Candidate finished at ${knowledge.finishedAt}.`);
    if (knowledge.exitAt) responses.push(`Candidate exited at ${knowledge.exitAt}.`);

    if (!responses.length && knowledge.lastTimestamp) {
      responses.push(`No explicit submit/finish/exit keywords were found; last recorded event in the log is ${knowledge.lastTimestamp} (approximate exam end time).`);
    }

    if (!responses.length) {
      return 'I did not detect a clear submit/finish/exit event timestamp in this log. Try asking another way, e.g. "When did the exam start?" or "What was the last activity time?"';
    }

    return responses.join(' ');
  }

  if (/\b(when).*(start|begin)\b/.test(q)) {
    if (knowledge.firstTimestamp) {
      return `Exam start is approximately ${knowledge.firstTimestamp} (first parsed event in log).`;
    }
    return 'Could not detect start time from the log; ensure the file has a valid timestamped first event.';
  }

  if (/\b(last\s+activity|last\s+event|latest\s+activity|latest\s+event|end\s*time)\b/.test(q)) {
    if (knowledge.lastTimestamp) {
      return `Last activity in the log is ${knowledge.lastTimestamp} (approximate end time).`;
    }
    return 'No last activity timestamp could be determined from the log.';
  }

  return [
    'I can answer questions about this uploaded CIL log such as:',
    '- time loss and where it happened',
    '- technical issues and examples',
    '- how many sections were attempted and which ones',
    '- non-technical summary',
    '- when candidate submitted, finished, or exited',
    '',
    'If you want to start over, say `reset` and upload a new file.'
  ].join('\n');
}

module.exports = {
  buildKnowledge,
  buildInitialPrompt,
  answerQuestion,
  formatDuration
};
