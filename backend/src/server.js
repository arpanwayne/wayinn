import { createApp } from './app.js';
import { config, publicUrlProblems } from './config.js';
import { startJobs } from './lib/jobs.js';

const app = createApp();
for (const p of publicUrlProblems()) {
  console.error(`\n*** ${p}\n*** Room QR codes, WhatsApp webhooks, Google Hotels links and booking links will be wrong until this is fixed.\n`);
}
app.listen(config.port, () => {
  console.log(`Wayinn API listening on :${config.port}`);
  startJobs();
});
