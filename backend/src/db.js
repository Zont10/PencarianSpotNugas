'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'), path = require('node:path');
const { hashPassword } = require('./auth');

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, nama TEXT NOT NULL,
    password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('USER','ADMIN')));
  CREATE TABLE IF NOT EXISTS tempat(
    id INTEGER PRIMARY KEY, nama_tempat TEXT NOT NULL, alamat TEXT, lat REAL, lng REAL,
    colokan_min INTEGER CHECK(colokan_min BETWEEN 0 AND 100), noise_level TEXT CHECK(noise_level IN ('Hening','Sedang','Ramai')), fasilitas_inklusif TEXT,
    wifi INTEGER CHECK(wifi IN (0,1)), fasilitas_lainnya TEXT, foto_speedtest TEXT,
    kontribusi_id INTEGER, diperbarui_pada TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS kontribusi(
    id INTEGER PRIMARY KEY, nama_tempat TEXT NOT NULL, alamat TEXT, lat REAL, lng REAL,
    colokan_min INTEGER CHECK(colokan_min BETWEEN 0 AND 100), noise_level TEXT CHECK(noise_level IN ('Hening','Sedang','Ramai')), fasilitas_inklusif TEXT,
    wifi INTEGER CHECK(wifi IN (0,1)), fasilitas_lainnya TEXT, foto_speedtest TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED','REVISION_NEEDED')),
    catatan_admin TEXT, user_id INTEGER NOT NULL REFERENCES users(id),
    dikirim_pada TEXT NOT NULL, diproses_oleh INTEGER REFERENCES users(id), diproses_pada TEXT, deleted_at TEXT);
  CREATE INDEX IF NOT EXISTS ix_kontribusi_status ON kontribusi(status, dikirim_pada, id);
  CREATE TABLE IF NOT EXISTS idempotency(
    key TEXT NOT NULL, user_id INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    kontribusi_id INTEGER NOT NULL REFERENCES kontribusi(id), created_at TEXT NOT NULL, PRIMARY KEY(key, user_id));
  CREATE TABLE IF NOT EXISTS ulasan(
    id INTEGER PRIMARY KEY, tempat_id INTEGER NOT NULL REFERENCES tempat(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), komentar TEXT NOT NULL,
    dibuat_pada TEXT NOT NULL, diperbarui_pada TEXT NOT NULL,
    UNIQUE(tempat_id, user_id));
  CREATE INDEX IF NOT EXISTS ix_ulasan_tempat ON ulasan(tempat_id, diperbarui_pada DESC, id DESC);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;\n${SCHEMA_SQL}`);
  // Migrasi ringan untuk database lama yang dibuat sebelum field fasilitas tersedia.
  const additions = {
    tempat: ['fasilitas_inklusif TEXT', 'wifi INTEGER CHECK(wifi IN (0,1))', 'fasilitas_lainnya TEXT', 'foto_speedtest TEXT'],
    kontribusi: ['fasilitas_inklusif TEXT', 'wifi INTEGER CHECK(wifi IN (0,1))', 'fasilitas_lainnya TEXT', 'foto_speedtest TEXT'],
  };
  for (const [table, definitions] of Object.entries(additions)) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    for (const definition of definitions) {
      const name = definition.split(' ')[0];
      if (!columns.some((column) => column.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    }
  }
  return db;
}

async function openTursoDb({ url, authToken }) {
  const { createClient } = require('@libsql/client');
  const client = createClient({ url, authToken });
  await client.executeMultiple(`PRAGMA foreign_keys=ON;\n${SCHEMA_SQL}`);
  return client;
}

function wrapLibsqlExecutor(exec) {
  return {
    get: async (sql, ...args) => {
      const r = await exec.execute({ sql, args });
      return r.rows[0];
    },
    all: async (sql, ...args) => {
      const r = await exec.execute({ sql, args });
      return r.rows;
    },
    run: async (sql, ...args) => {
      const r = await exec.execute({ sql, args });
      return {
        lastInsertRowid: r.lastInsertRowid !== undefined ? Number(r.lastInsertRowid) : 0,
        changes: r.rowsAffected,
      };
    },
  };
}

function wrapDb(db) {
  if (typeof db.prepare === 'function') {
    const syncOps = {
      get: async (sql, ...args) => db.prepare(sql).get(...args),
      all: async (sql, ...args) => db.prepare(sql).all(...args),
      run: async (sql, ...args) => db.prepare(sql).run(...args),
    };
    return {
      ...syncOps,
      tx: async (fn) => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const r = await fn(syncOps);
          db.exec('COMMIT');
          return r;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
    };
  }

  const base = wrapLibsqlExecutor(db);
  return {
    ...base,
    tx: async (fn) => {
      const trx = await db.transaction('write');
      try {
        const r = await fn(wrapLibsqlExecutor(trx));
        await trx.commit();
        return r;
      } catch (e) {
        await trx.rollback();
        throw e;
      }
    },
  };
}

/** Transaksi atomik; BEGIN IMMEDIATE mengunci tulis sehingga cek-status + update tidak bisa disela request lain. */
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function seed(db, o = {}) {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c === 0) {
    const ins = db.prepare('INSERT INTO users(email,nama,password_hash,role) VALUES(?,?,?,?)');
    if (o.adminEmail && o.adminPassword) ins.run(o.adminEmail.toLowerCase(), 'Admin SNIJ', hashPassword(o.adminPassword), 'ADMIN');
    if (o.userEmail && o.userPassword) ins.run(o.userEmail.toLowerCase(), 'Pengguna', hashPassword(o.userPassword), 'USER');
  }
  if (o.demoTempat === true && db.prepare('SELECT COUNT(*) c FROM tempat').get().c === 0) {
    const now = new Date().toISOString();
    const ins = db.prepare('INSERT INTO tempat(nama_tempat,alamat,lat,lng,colokan_min,noise_level,diperbarui_pada) VALUES(?,?,?,?,?,?,?)');
    [['Kafe Demo Gejayan', 'Jl. Contoh No. 1', -7.775, 110.39, 90, 'Hening'], ['Perpustakaan Demo Kampus', 'Jl. Contoh No. 2', -7.77, 110.38, 70, 'Hening'],
     ['Kopi Demo Sudut', 'Jl. Contoh No. 3', -7.78, 110.4, 70, 'Sedang'], ['Co-working Demo', 'Jl. Contoh No. 4', -7.76, 110.37, 100, 'Sedang'],
     ['Warung Demo Nugas', 'Jl. Contoh No. 5', -7.79, 110.41, 40, 'Ramai'], ['Kafe Demo Cafe Mlati', 'Jl. Contoh No. 6', -7.74, 110.35, 70, 'Hening'],
     ['Taman Baca Demo', 'Jl. Contoh No. 7', -7.77, 110.36, 70, 'Hening'], ['Cafe Demo Seturan', 'Jl. Contoh No. 8', -7.76, 110.42, 70, 'Hening']
    ].forEach((r) => ins.run(...r, now));
  }
}

async function seedAsync(db, o = {}, jogjaSpots = []) {
  const q = wrapDb(db);
  const userCount = (await q.get('SELECT COUNT(*) c FROM users')).c;
  if (Number(userCount) === 0) {
    if (o.adminEmail && o.adminPassword) {
      await q.run('INSERT INTO users(email,nama,password_hash,role) VALUES(?,?,?,?)', o.adminEmail.toLowerCase(), 'Admin SNIJ', hashPassword(o.adminPassword), 'ADMIN');
    }
    if (o.userEmail && o.userPassword) {
      await q.run('INSERT INTO users(email,nama,password_hash,role) VALUES(?,?,?,?)', o.userEmail.toLowerCase(), 'Pengguna', hashPassword(o.userPassword), 'USER');
    }
  }
  if (jogjaSpots.length > 0) {
    const tempatCount = (await q.get('SELECT COUNT(*) c FROM tempat')).c;
    if (Number(tempatCount) === 0) {
      const now = new Date().toISOString();
      for (const row of jogjaSpots) {
        await q.run(
          'INSERT INTO tempat(nama_tempat,alamat,lat,lng,colokan_min,noise_level,fasilitas_inklusif,wifi,fasilitas_lainnya,diperbarui_pada) VALUES(?,?,?,?,?,?,?,?,?,?)',
          ...row,
          now,
        );
      }
    }
  }
}

module.exports = { openDb, openTursoDb, wrapDb, tx, seed, seedAsync };
