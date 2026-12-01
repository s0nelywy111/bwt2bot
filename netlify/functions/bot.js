const { createTelegramBotHandler } = require('../../lib/telegram-bot-core');

exports.handler = createTelegramBotHandler(process.env);