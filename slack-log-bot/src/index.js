const dotenv = require('dotenv');
const { createSlackApp } = require('./slackBot');

dotenv.config();

async function start() {
  const app = createSlackApp();
  await app.start();
  console.log('Slack Log Analysis Bot is running.');
}

start().catch((error) => {
  console.error('Failed to start Slack app:', error);
  process.exit(1);
});
