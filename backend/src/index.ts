import { app } from './app';
import { env } from './config/env';
import { connectDatabase } from './db/pool';
import { startReminderScheduler } from './services/reminders';
import { initScoringEngine } from './services/scoring';

Promise.all([connectDatabase(), initScoringEngine()])
  .then(() => {
    app.listen(env.PORT, () => {
      console.log(`BrainsWay Deep TMS API listening on http://localhost:${env.PORT}`);
    });
    startReminderScheduler();
  })
  .catch((err) => {
    console.error('Startup failed (PostgreSQL / scoring engine):', err.message);
    process.exit(1);
  });
