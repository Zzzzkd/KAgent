'use strict';
if (process.versions.electron || !/^(22|24)\./.test(process.versions.node)) throw Error('Use standalone Node.js 22 or 24');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
try {
  if (db.prepare('SELECT 42 AS value').get().value !== 42) throw Error('SQLite query failed');
  console.log(JSON.stringify({ node: process.versions.node, napi: process.versions.napi, sqlite: 42 }));
} finally { db.close(); }
