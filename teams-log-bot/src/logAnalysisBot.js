const { ActivityHandler, CardFactory, MessageFactory } = require('botbuilder');
const {
  analyzeBuffer,
  analyzeText,
  buildAdaptiveCard,
  buildSummaryText
} = require('./logAnalyzer');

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

    if (lower === 'help') {
      await context.sendActivity(
        [
          'Usage:',
          '1. Upload a log file: `.log`, `.txt`, `.csv`, `.xls`, `.xlsx`',
          '2. Or paste logs directly in chat',
          '3. Optional command: `analyze <paste logs here>`'
        ].join('\n')
      );
      return;
    }

    const body = lower.startsWith('analyze ') ? normalized.slice(8).trim() : normalized;
    const result = analyzeText(body, 'chat-message');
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
