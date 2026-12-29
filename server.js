'use strict';

const { CONFIG } = require('./src/config');
const { createApp } = require('./src/server');
const { runScheduledWeeklyReports } = require('./src/assistant');

const { server, db } = createApp();

// Hourly check: on Mondays (Asia/Colombo), Miss. Finora auto-generates weekly reports
// for all opted-in users, sends system notifications, and emails if SMTP is configured.
const runWeeklyCheck = () => {
  runScheduledWeeklyReports(db).then((res) => {
    if (res.ran && res.count > 0) {
      console.log(`[Miss. Finora] Generated ${res.count} weekly report(s).`);
    }
  }).catch((err) => {
    console.error('[Miss. Finora] Weekly report check failed:', err.message);
  });
};

server.listen(CONFIG.PORT, CONFIG.HOST, () => {
  console.log(`FINORA server running at http://${CONFIG.HOST}:${CONFIG.PORT}`);
  console.log(`Database: ${CONFIG.DB_PATH}`);
  setTimeout(runWeeklyCheck, 5000);
  setInterval(runWeeklyCheck, 1000 * 60 * 60).unref();
});
