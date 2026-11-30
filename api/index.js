'use strict';
const path = require('node:path');
const { openDb, openTursoDb, seedAsync } = require('../backend/src/db');
const { createApp } = require('../backend/src/app');
const { JOGJA_SPOTS } = require('../backend/seed-jogja');

const dbFile = process.env.DB_FILE || '/tmp/snij.db';
const uploadDir = process.env.UPLOAD_DIR || '/tmp/snij-uploads';
const jwtSecret = process.env.JWT_SECRET || 'snij-vercel-default-secret-key-2026-32chars';

let appPromise;

async function getHandler() {
  if (!appPromise) {
    appPromise = (async () => {
      const db = process.env.TURSO_DATABASE_URL
        ? await openTursoDb({
            url: process.env.TURSO_DATABASE_URL,
            authToken: process.env.TURSO_AUTH_TOKEN,
          })
        : openDb(dbFile);

      await seedAsync(
        db,
        {
          adminEmail: process.env.SEED_ADMIN_EMAIL || 'admin@snij.id',
          adminPassword: process.env.SEED_ADMIN_PASSWORD || 'AdminSnij2026!',
          userEmail: process.env.SEED_USER_EMAIL || 'user@snij.id',
          userPassword: process.env.SEED_USER_PASSWORD || 'UserSnij2026!',
        },
        JOGJA_SPOTS,
      );

      return createApp({
        db,
        jwtSecret,
        jwtTtl: +process.env.JWT_TTL_SECONDS || 28800,
        corsOrigin: process.env.CORS_ORIGIN || '*',
        uploadDir: path.resolve(uploadDir),
        log: false,
      });
    })().catch((err) => {
      appPromise = undefined;
      throw err;
    });
  }
  return appPromise;
}

module.exports = async function vercelHandler(req, res) {
  const handle = await getHandler();
  return handle(req, res);
};
