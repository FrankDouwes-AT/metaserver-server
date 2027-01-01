/**
 * Creates (or brings up to date) the server's tables in the shared database: `npm run db:setup`.
 * Safe to run any time and next to the web's own setup: it only touches the server's tables and its own
 * `schema_versions` row. The database file is METASERVER_DATA_DIR/metaserver.db, or DATABASE_PATH when set.
 */

import { join } from 'path';
import { openDatabase } from '../src/db/database';
import { repoPath } from '../src/paths';

const file = process.env.DATABASE_PATH?.trim() || join(process.env.METASERVER_DATA_DIR ?? repoPath('data'), 'metaserver.db');
const db = openDatabase(file);
const { version } = db.prepare("SELECT version FROM schema_versions WHERE owner = 'server'").get() as { version: number };
console.log(`Server schema is up to date in ${file} (version ${version}).`);
db.close();
