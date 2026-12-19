// Usage: EVCC_PASSWORD=… node server/import/cli.ts --url http://evcc.local [--no-settings] [--no-history]
//        (or --password-file <file>; data dir from DATA_DIR, default ./data)
// Stop the running Heliostat server first or run it inside the container: `docker compose exec heliostat npm run import:evcc -- --url …`
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Db } from '../db.ts';
import { LogSink } from '../log.ts';
import { settingsSchema, withDefaults } from '../settings.ts';
import { importFromEvcc } from './evcc.ts';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    'password-file': { type: 'string' },
    'no-settings': { type: 'boolean', default: false },
    'no-history': { type: 'boolean', default: false },
  },
});

if (!values.url) {
  console.error('missing --url');
  process.exit(1);
}
const password = values['password-file']
  ? readFileSync(values['password-file'], 'utf8').replace(/\r?\n$/, '')
  : (process.env.EVCC_PASSWORD ?? '');

const dataDir = resolve(process.env.DATA_DIR ?? join(import.meta.dirname, '..', '..', 'data'));
const db = new Db(join(dataDir, 'heliostat.db'));
const sink = new LogSink();
sink.attachDb(db);
const { settings } = withDefaults(db.getKv('settings'));

const { result, settings: imported } = await importFromEvcc(
  db,
  settings,
  { url: values.url, password, importSettings: !values['no-settings'], importHistory: !values['no-history'] },
  sink.logger('import'),
);
if (imported) db.setKv('settings', settingsSchema.parse(imported));
console.log(JSON.stringify(result, null, 2));
db.close();
