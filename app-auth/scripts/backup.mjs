#!/usr/bin/env node
/**
 * Database operations CLI for the SQLite build.
 *
 *   node scripts/backup.mjs backup   [--reason text]
 *   node scripts/backup.mjs list
 *   node scripts/backup.mjs verify   <file|manifest>
 *   node scripts/backup.mjs restore  <file|manifest>
 *   node scripts/backup.mjs prune    [--keep n]
 *   node scripts/backup.mjs upgrade  [--simulate-failure]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { config } from '../src/config.js';
import {
  backupNow, listBackups, prune, restoreBackup, verifyBackup, upgradeWithRecovery, liveFile,
} from '../src/backup-sqlite.js';

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : dflt;
};
const positional = rest.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a));
const out = (obj) => console.log(JSON.stringify(obj, null, 2));

const req = createRequire(import.meta.url);

function applySchema() {
  const Database = req(process.env.DAFTAR_SQLITE_MODULE || 'better-sqlite3');
  const db = new Database(liveFile(), { fileMustExist: true });
  try {
    db.exec(fs.readFileSync(path.join(config.root, 'db', 'schema-sqlite.sql'), 'utf8'));
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

switch (cmd) {
  case 'backup':
    out({ engine: 'sqlite', database: liveFile(), backup: await backupNow(arg('reason', 'manual')) });
    break;

  case 'list':
    out({ database: liveFile(), backups: listBackups() });
    break;

  case 'verify': {
    if (!positional[0]) throw new Error('verify needs a backup path');
    const res = verifyBackup(positional[0]);
    out({ verified: res.ok, problems: res.problems, manifest: res.manifest });
    process.exitCode = res.ok ? 0 : 1;
    break;
  }

  case 'restore': {
    if (!positional[0]) throw new Error('restore needs a backup path');
    out({ engine: 'sqlite', restore: restoreBackup(positional[0]) });
    break;
  }

  case 'prune':
    out({ removed: prune(undefined, Number(arg('keep', process.env.DAFTAR_BACKUP_KEEP || 5))) });
    break;

  case 'upgrade': {
    const res = await upgradeWithRecovery(applySchema, { simulateFailure: rest.includes('--simulate-failure') });
    out(res);
    process.exitCode = res.ok ? 0 : 2;
    break;
  }

  default:
    console.log('usage: backup.mjs <backup|list|verify|restore|prune|upgrade> [args]');
    process.exitCode = 1;
}
