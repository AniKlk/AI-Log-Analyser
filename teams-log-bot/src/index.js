const restify = require('restify');
const { BotFrameworkAdapter } = require('botbuilder');
const dotenv = require('dotenv');
const { LogAnalysisBot } = require('./logAnalysisBot');

dotenv.config();

const requiredEnvVars = ['MicrosoftAppId', 'MicrosoftAppPassword'];
for (const key of requiredEnvVars) {
  if (!process.env[key]) {
    console.warn(`Warning: Missing env var ${key}.`);
  }
}

const adapter = new BotFrameworkAdapter({
  appId: process.env.MicrosoftAppId,
  appPassword: process.env.MicrosoftAppPassword
});

adapter.onTurnError = async (context, error) => {
  console.error('[onTurnError]', error);
  await context.sendActivity('An unexpected error occurred while processing your logs.');
};

const bot = new LogAnalysisBot();
const server = restify.createServer();

server.use(restify.plugins.bodyParser());

server.listen(process.env.PORT || 3978, () => {
  console.log(`Teams Log Analysis Bot listening on ${server.url}`);
});

server.post('/api/messages', async (req, res) => {
  await adapter.processActivity(req, res, async (turnContext) => bot.run(turnContext));
});
