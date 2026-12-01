const { createTelegramBotHandler } = require('../lib/telegram-bot-core');

const handler = createTelegramBotHandler(process.env);

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed');
    return;
  }

  try {
    const result = await handler({
      httpMethod: req.method,
      body: typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
    });

    res.status(result.statusCode || 200).send(result.body || 'OK');
  } catch (error) {
    console.error('Vercel bot handler error:', error);
    res.status(500).send('Error');
  }
};