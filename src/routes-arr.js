// Settings → Import from Sonarr and Radarr
import { readArr, summarise, runImport, job, lastImport } from './arr.js';

export function registerImportArrRoutes({ route, db, ctx, HttpError }) {
  route('POST', '/api/import-arr/preview', async ({ body }) => {
    try { return summarise(db, await readArr(body)); } catch (err) { throw new HttpError(400, err.message); }
  });
  route('POST', '/api/import-arr/run', ({ body }) => {
    if (job.running) throw new HttpError(409, 'An import is already running');
    runImport(ctx, body).catch((err) => ctx.log(`Sonarr/Radarr import crashed: ${err.stack || err}`));
    return { started: true };
  });
  route('GET', '/api/import-arr/status', ({ query }) => {
    if (query.get('clear') === '1' && !job.running) Object.assign(job, { phase: null, done: 0, total: 0, log: [], result: null, error: null });
    return { ...job, log: job.log.slice(-200), lastImport: lastImport(db) };
  });
}
