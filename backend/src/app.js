'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ApiError, sendJson, errorBody, success, readBody } = require('./http');
const { signJwt, verifyJwt, verifyPassword, hashPassword, DUMMY_HASH } = require('./auth');
const { wrapDb } = require('./db');

const NOISE = ['Hening', 'Sedang', 'Ramai'];
const STATUS = ['PENDING', 'APPROVED', 'REJECTED', 'REVISION_NEEDED'];
const INCLUSIVE_FACILITIES = ['Akses kursi roda', 'Toilet aksesibel', 'Parkir disabilitas', 'Jalur pemandu', 'Ruang laktasi', 'Ruang ibadah', 'Area ramah anak'];
const OTHER_FACILITIES = ['AC', 'Toilet', 'Parkir', 'Mushola', 'Area outdoor', 'Ruang non-smoking'];
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_IMAGE_SIZE = 3 * 1024 * 1024;
const isInt = (v) => /^-?\d+$/.test(String(v).trim());
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const fail422 = (message, fields) => { throw new ApiError(422, 'VALIDATION_ERROR', message, fields); };
const toBool = (cond, fields, k, msg) => { if (!cond) fields[k] = msg; };

function createApp({ db, jwtSecret, jwtTtl = 28800, corsOrigin = '*', uploadDir = path.join(__dirname, '..', 'uploads'), log = false }) {
  const q = wrapDb(db);
  const loginFails = new Map(); // rate limit login sederhana (in-memory)

  // ---------- util ----------
  async function authenticate(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    const payload = m && verifyJwt(m[1], jwtSecret);
    if (!payload) throw new ApiError(401, 'UNAUTHORIZED', 'Sesi tidak valid atau telah berakhir. Silakan masuk kembali.');
    const u = await q.get('SELECT id,email,nama,role FROM users WHERE id=?', payload.sub);
    if (!u) throw new ApiError(401, 'UNAUTHORIZED', 'Sesi tidak valid atau telah berakhir. Silakan masuk kembali.');
    return u; // role diambil dari DB (bukan dari klaim token)
  }
  function paging(q, fields, defLimit) {
    let page = 1, limit = defLimit;
    if (!blank(q.page)) { if (!isInt(q.page) || +q.page < 1) fields.page = 'Harus bilangan bulat >= 1'; else page = +q.page; }
    if (!blank(q.limit)) { if (!isInt(q.limit) || +q.limit < 1 || +q.limit > 100) fields.limit = 'Harus bilangan bulat 1–100'; else limit = +q.limit; }
    return { page, limit };
  }
  const meta = (page, limit, total) => ({ page, limit, total, total_pages: Math.ceil(total / limit) });
  const like = (s) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;
  const dirOf = (q, fields, def) => {
    if (blank(q.order)) return def;
    const o = String(q.order).toLowerCase();
    if (o !== 'asc' && o !== 'desc') { fields.order = 'Pilih: asc atau desc'; return def; }
    return o;
  };
  const kontribusiOut = (r) => ({ id: r.id, nama_tempat: r.nama_tempat, alamat: r.alamat, lat: r.lat, lng: r.lng,
    colokan_min: r.colokan_min, noise_level: r.noise_level, status: r.status, catatan_admin: r.catatan_admin,
    fasilitas_inklusif: parseInclusive(r.fasilitas_inklusif), wifi: r.wifi === null ? null : Boolean(r.wifi),
    fasilitas_lainnya: parseFacilities(r.fasilitas_lainnya), foto_speedtest: r.foto_speedtest,
    dikirim_pada: r.dikirim_pada, diproses_pada: r.diproses_pada ?? null });

  const parseInclusive = (value) => {
    if (!value) return null;
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((item) => INCLUSIVE_FACILITIES.includes(item)) : null; }
    catch { return null; }
  };
  const parseFacilities = (value) => {
    if (!value) return null;
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((item) => OTHER_FACILITIES.includes(item)) : null; }
    catch { return null; }
  };
  const reviewOut = (row) => ({
    id: row.id,
    rating: row.rating,
    komentar: row.komentar,
    nama_pengguna: row.nama_pengguna,
    dibuat_pada: row.dibuat_pada,
    diperbarui_pada: row.diperbarui_pada,
  });
  const imageIsValid = (mime, data) => {
    if (mime === 'image/jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    if (mime === 'image/png') return data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    return mime === 'image/webp' && data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  };

  // ---------- handlers ----------
  const registerUser = async ({ req, res }) => {
    const b = await readBody(req), f = {};
    const nama = typeof b.nama === 'string' ? b.nama.trim().replace(/\s+/g, ' ') : '';
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    const password = typeof b.password === 'string' ? b.password : '';
    if (!nama) f.nama = 'Nama wajib diisi';
    else if (nama.length < 2 || nama.length > 120) f.nama = 'Nama harus 2–120 karakter';
    if (!email) f.email = 'Email wajib diisi';
    else if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) f.email = 'Format email tidak valid';
    if (!password) f.password = 'Kata sandi wajib diisi';
    else if (password.length < 8 || password.length > 128) f.password = 'Kata sandi harus 8–128 karakter';
    else if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) f.password = 'Kata sandi harus mengandung huruf dan angka';
    if (Object.keys(f).length) fail422('Pendaftaran belum dapat diproses. Periksa kembali isian Anda.', f);

    let user;
    await q.tx(async (tq) => {
      if (await tq.get('SELECT id FROM users WHERE email=?', email)) throw new ApiError(409, 'STATE_CONFLICT', 'Email tersebut sudah terdaftar.', { email: 'Gunakan email lain atau masuk ke akun Anda.' });
      const result = await tq.run('INSERT INTO users(email,nama,password_hash,role) VALUES(?,?,?,?)', email, nama, hashPassword(password), 'USER');
      user = await tq.get('SELECT id,email,nama,role FROM users WHERE id=?', result.lastInsertRowid);
    });
    sendJson(res, 201, success('Pendaftaran berhasil. Silakan masuk ke akun Anda.', { user }));
  };

  const login = async ({ req, res, ip }) => {
    const b = await readBody(req), f = {};
    if (typeof b.email !== 'string' || !b.email.trim()) f.email = 'Email wajib diisi';
    if (typeof b.password !== 'string' || !b.password) f.password = 'Kata sandi wajib diisi';
    if (Object.keys(f).length) fail422('Periksa kembali isian login.', f);
    const email = b.email.trim().toLowerCase(), rk = `${ip}|${email}`, rec = loginFails.get(rk);
    if (rec && rec.n >= 10 && rec.until > Date.now()) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.');
    const u = await q.get('SELECT * FROM users WHERE email=?', email);
    const okPw = verifyPassword(b.password, u ? u.password_hash : DUMMY_HASH);
    if (!u || !okPw) {
      const n = (rec && rec.until > Date.now() ? rec.n : 0) + 1; loginFails.set(rk, { n, until: Date.now() + 15 * 60e3 });
      throw new ApiError(401, 'UNAUTHORIZED', 'Email atau kata sandi salah.');
    }
    loginFails.delete(rk);
    const token = signJwt({ sub: u.id, role: u.role, email: u.email }, jwtSecret, jwtTtl);
    sendJson(res, 200, success('Login berhasil.', { token, token_type: 'Bearer', expires_in: jwtTtl, user: { id: u.id, email: u.email, nama: u.nama, role: u.role } }));
  };

  const listTempat = async ({ res, query: queryParams }) => {
    const f = {}, where = [], args = [];
    const { page, limit } = paging(queryParams, f, 20);
    if (!blank(queryParams.q)) {
      const s = String(queryParams.q).trim();
      if (s.length < 2 || s.length > 60) f.q = 'Panjang pencarian 2–60 karakter';
      else { where.push("(nama_tempat LIKE ? ESCAPE '\\' OR alamat LIKE ? ESCAPE '\\')"); args.push(like(s), like(s)); }
    }
    if (!blank(queryParams.colokan_min)) {
      if (!isInt(queryParams.colokan_min) || +queryParams.colokan_min < 0 || +queryParams.colokan_min > 100) f.colokan_min = 'Harus bilangan bulat 0–100';
      else { where.push('colokan_min >= ?'); args.push(+queryParams.colokan_min); }
    }
    if (!blank(queryParams.noise)) {
      const vals = String(queryParams.noise).split(',').map((x) => x.trim());
      if (vals.some((v) => !NOISE.includes(v))) f.noise = 'Pilih: Hening, Sedang, Ramai';
      else { where.push(`noise_level IN (${vals.map(() => '?').join(',')})`); args.push(...vals); }
    }
    if (!blank(queryParams.wifi)) {
      if (!['true', 'false', '1', '0'].includes(String(queryParams.wifi).toLowerCase())) f.wifi = 'Pilih: true atau false';
      else { where.push('wifi = ?'); args.push(['true', '1'].includes(String(queryParams.wifi).toLowerCase()) ? 1 : 0); }
    }
    if (!blank(queryParams.fasilitas)) {
      const vals = String(queryParams.fasilitas).split(',').map((x) => x.trim());
      if (vals.some((v) => !OTHER_FACILITIES.includes(v)) || new Set(vals).size !== vals.length) f.fasilitas = 'Pilih fasilitas yang tersedia dan tidak berulang';
      else for (const value of vals) { where.push('fasilitas_lainnya LIKE ?'); args.push(`%${JSON.stringify(value)}%`); }
    }
    const SORTS = { diperbarui_pada: 'diperbarui_pada', colokan_min: 'colokan_min', nama_tempat: 'nama_tempat', nama: 'nama_tempat' };
    let sortCol = 'diperbarui_pada';
    if (!blank(queryParams.sort)) { if (!Object.hasOwn(SORTS, queryParams.sort)) f.sort = 'Pilih: diperbarui_pada, colokan_min, nama_tempat'; else sortCol = SORTS[queryParams.sort]; }
    const dir = dirOf(queryParams, f, sortCol === 'nama_tempat' ? 'asc' : 'desc');
    if (Object.keys(f).length) fail422('Periksa filter Anda.', f);
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((await q.get(`SELECT COUNT(*) c FROM tempat ${w}`, ...args)).c);
    const rows = (await q.all(`SELECT id,nama_tempat,alamat,lat,lng,colokan_min,noise_level,fasilitas_inklusif,wifi,fasilitas_lainnya,foto_speedtest,diperbarui_pada FROM tempat ${w}
      ORDER BY ${sortCol} ${dir}, id ${dir} LIMIT ? OFFSET ?`, ...args, limit, (page - 1) * limit))
      .map((row) => ({ ...row, fasilitas_inklusif: parseInclusive(row.fasilitas_inklusif), wifi: row.wifi === null ? null : Boolean(row.wifi), fasilitas_lainnya: parseFacilities(row.fasilitas_lainnya) }));
    sendJson(res, 200, success(total ? 'Berhasil mengambil daftar tempat.' : 'Belum ada tempat yang cocok', rows, meta(page, limit, total)));
  };

  const getTempat = async ({ res, params }) => {
    const r = await q.get('SELECT id,nama_tempat,alamat,lat,lng,colokan_min,noise_level,fasilitas_inklusif,wifi,fasilitas_lainnya,foto_speedtest,diperbarui_pada FROM tempat WHERE id=?', +params[0]);
    if (!r) throw new ApiError(404, 'NOT_FOUND', 'Tempat tidak ditemukan.');
    sendJson(res, 200, success('Berhasil mengambil detail tempat.', { ...r, fasilitas_inklusif: parseInclusive(r.fasilitas_inklusif), wifi: r.wifi === null ? null : Boolean(r.wifi), fasilitas_lainnya: parseFacilities(r.fasilitas_lainnya) }));
  };

  const listUlasan = async ({ res, params, query: queryParams }) => {
    const tempatId = Number(params[0]), fields = {};
    if (!Number.isSafeInteger(tempatId) || tempatId < 1 || !(await q.get('SELECT id FROM tempat WHERE id=?', tempatId))) {
      throw new ApiError(404, 'NOT_FOUND', 'Tempat tidak ditemukan.');
    }
    const { page, limit } = paging(queryParams, fields, 10);
    if (Object.keys(fields).length) fail422('Periksa parameter ulasan.', fields);
    const total = Number((await q.get('SELECT COUNT(*) AS count FROM ulasan WHERE tempat_id=?', tempatId)).count);
    const average = (await q.get('SELECT AVG(rating) AS average FROM ulasan WHERE tempat_id=?', tempatId)).average;
    const rows = await q.all(`SELECT r.id,r.rating,r.komentar,r.dibuat_pada,r.diperbarui_pada,u.nama AS nama_pengguna
      FROM ulasan r JOIN users u ON u.id=r.user_id WHERE r.tempat_id=?
      ORDER BY r.diperbarui_pada DESC,r.id DESC LIMIT ? OFFSET ?`, tempatId, limit, (page - 1) * limit);
    sendJson(res, 200, success('Berhasil mengambil ulasan tempat.', {
      ringkasan: { rata_rata: average === null ? null : Math.round(Number(average) * 10) / 10, total },
      ulasan: rows.map(reviewOut),
    }, meta(page, limit, total)));
  };

  const getUlasanSaya = async ({ res, params, user }) => {
    const tempatId = Number(params[0]);
    if (!Number.isSafeInteger(tempatId) || tempatId < 1 || !(await q.get('SELECT id FROM tempat WHERE id=?', tempatId))) {
      throw new ApiError(404, 'NOT_FOUND', 'Tempat tidak ditemukan.');
    }
    const row = await q.get(`SELECT r.id,r.rating,r.komentar,r.dibuat_pada,r.diperbarui_pada,u.nama AS nama_pengguna
      FROM ulasan r JOIN users u ON u.id=r.user_id WHERE r.tempat_id=? AND r.user_id=?`, tempatId, user.id);
    sendJson(res, 200, success(row ? 'Ulasan Anda ditemukan.' : 'Anda belum mengulas tempat ini.', row ? reviewOut(row) : null));
  };

  const saveUlasan = async ({ req, res, params, user }) => {
    const tempatId = Number(params[0]), body = await readBody(req), fields = {};
    for (const key of Object.keys(body)) if (key !== 'rating' && key !== 'komentar') fields[key] = 'Field ini tidak didukung.';
    if (!Number.isSafeInteger(tempatId) || tempatId < 1) throw new ApiError(404, 'NOT_FOUND', 'Tempat tidak ditemukan.');
    if (!Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5) fields.rating = 'Rating harus bilangan bulat 1–5.';
    let komentar = '';
    if (typeof body.komentar !== 'string' || !body.komentar.trim()) fields.komentar = 'Komentar wajib diisi.';
    else if (body.komentar.trim().length > 1000) fields.komentar = 'Komentar maksimal 1000 karakter.';
    else komentar = body.komentar.trim();
    if (Object.keys(fields).length) fail422('Ulasan belum dapat disimpan. Periksa kembali isian Anda.', fields);

    const saved = await q.tx(async (tq) => {
      if (!(await tq.get('SELECT id FROM tempat WHERE id=?', tempatId))) throw new ApiError(404, 'NOT_FOUND', 'Tempat tidak ditemukan.');
      const now = new Date().toISOString();
      await tq.run(`INSERT INTO ulasan(tempat_id,user_id,rating,komentar,dibuat_pada,diperbarui_pada)
        VALUES(?,?,?,?,?,?)
        ON CONFLICT(tempat_id,user_id) DO UPDATE SET
          rating=excluded.rating,komentar=excluded.komentar,diperbarui_pada=excluded.diperbarui_pada`,
        tempatId, user.id, body.rating, komentar, now, now);
      return tq.get(`SELECT r.id,r.rating,r.komentar,r.dibuat_pada,r.diperbarui_pada,u.nama AS nama_pengguna
        FROM ulasan r JOIN users u ON u.id=r.user_id WHERE r.tempat_id=? AND r.user_id=?`, tempatId, user.id);
    });
    sendJson(res, 200, success('Ulasan berhasil disimpan.', reviewOut(saved)));
  };

  function validateKontribusi(b) {
    const f = {}, p = {};
    if (typeof b.nama_tempat !== 'string' || !b.nama_tempat.trim()) f.nama_tempat = 'Nama tempat wajib diisi';
    else if (b.nama_tempat.trim().length > 120) f.nama_tempat = 'Maksimal 120 karakter';
    else p.nama_tempat = b.nama_tempat.trim().replace(/\s+/g, ' ');
    const ck = 'colokan_min' in b ? 'colokan_min' : ('persen_colokan' in b ? 'persen_colokan' : 'colokan_min');
    p.colokan_min = null;
    if (!blank(b[ck])) {
      if (!isInt(b[ck]) || (typeof b[ck] === 'number' && !Number.isInteger(b[ck]))) f[ck] = 'Persentase colokan harus berupa angka bulat';
      else if (+b[ck] < 0 || +b[ck] > 100) f[ck] = 'Persentase colokan harus 0–100%';
      else p.colokan_min = +b[ck];
    }
    p.noise_level = null;
    if (!blank(b.noise_level)) { if (!NOISE.includes(b.noise_level)) f.noise_level = 'Pilih: Hening, Sedang, Ramai'; else p.noise_level = b.noise_level; }
    p.fasilitas_inklusif = null;
    if (!blank(b.fasilitas_inklusif)) {
      if (!Array.isArray(b.fasilitas_inklusif) || b.fasilitas_inklusif.length > INCLUSIVE_FACILITIES.length || b.fasilitas_inklusif.some((item) => !INCLUSIVE_FACILITIES.includes(item))) {
        f.fasilitas_inklusif = `Pilih maksimal ${INCLUSIVE_FACILITIES.length} fasilitas yang tersedia.`;
      } else if (new Set(b.fasilitas_inklusif).size !== b.fasilitas_inklusif.length) {
        f.fasilitas_inklusif = 'Fasilitas tidak boleh dipilih berulang.';
      } else p.fasilitas_inklusif = JSON.stringify(b.fasilitas_inklusif);
    }
    p.wifi = null;
    if (b.wifi !== undefined && b.wifi !== null) {
      if (typeof b.wifi !== 'boolean') f.wifi = 'Pilih true atau false';
      else p.wifi = b.wifi ? 1 : 0;
    }
    p.fasilitas_lainnya = null;
    if (!blank(b.fasilitas_lainnya)) {
      if (!Array.isArray(b.fasilitas_lainnya) || b.fasilitas_lainnya.length > OTHER_FACILITIES.length || b.fasilitas_lainnya.some((item) => !OTHER_FACILITIES.includes(item))) {
        f.fasilitas_lainnya = `Pilih maksimal ${OTHER_FACILITIES.length} fasilitas yang tersedia.`;
      } else if (new Set(b.fasilitas_lainnya).size !== b.fasilitas_lainnya.length) {
        f.fasilitas_lainnya = 'Fasilitas tidak boleh dipilih berulang.';
      } else p.fasilitas_lainnya = JSON.stringify(b.fasilitas_lainnya);
    }
    p.foto_speedtest = null;
    if (!blank(b.foto_speedtest)) {
      if (typeof b.foto_speedtest !== 'string' || !/^\/api\/v1\/uploads\/speedtest\/[0-9a-f-]{36}\.(jpg|png|webp)$/.test(b.foto_speedtest)) {
        f.foto_speedtest = 'Unggah foto speedtest menggunakan endpoint yang tersedia.';
      } else p.foto_speedtest = b.foto_speedtest;
    }
    p.alamat = null;
    if (!blank(b.alamat)) { if (typeof b.alamat !== 'string' || b.alamat.trim().length > 255) f.alamat = 'Maksimal 255 karakter'; else p.alamat = b.alamat.trim(); }
    p.lat = null; p.lng = null;
    if (!blank(b.lat) || !blank(b.lng)) {
      const lat = Number(b.lat), lng = Number(b.lng);
      toBool(!blank(b.lat) && Number.isFinite(lat) && lat >= -90 && lat <= 90, f, 'lat', 'Latitude harus angka -90 s.d. 90');
      toBool(!blank(b.lng) && Number.isFinite(lng) && lng >= -180 && lng <= 180, f, 'lng', 'Longitude harus angka -180 s.d. 180');
      if (!f.lat && !f.lng) { p.lat = lat; p.lng = lng; }
    }
    if (Object.keys(f).length) fail422('Kontribusi belum terkirim. Periksa kembali isian form Anda.', f);
    return p; // id, status, dikirim_pada, catatan_admin dari klien diabaikan
  }

  const createKontribusi = async ({ req, res, user }) => {
    const p = validateKontribusi(await readBody(req));
    const key = req.headers['idempotency-key'];
    if (key !== undefined && !/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) fail422('Header Idempotency-Key tidak valid.', { 'Idempotency-Key': 'Gunakan 8–128 karakter (disarankan UUID)' });
    const fp = crypto.createHash('sha256').update(JSON.stringify(p)).digest('hex');
    let rec, replay = false;
    await q.tx(async (tq) => {
      if (key) {
        const ex = await tq.get('SELECT * FROM idempotency WHERE key=? AND user_id=?', key, user.id);
        if (ex) {
          if (ex.fingerprint !== fp) throw new ApiError(409, 'STATE_CONFLICT', 'Idempotency-Key sudah dipakai untuk data yang berbeda.');
          rec = await tq.get('SELECT * FROM kontribusi WHERE id=?', ex.kontribusi_id); replay = true; return;
        }
      }
      const now = new Date().toISOString();
      const r = await tq.run(`INSERT INTO kontribusi(nama_tempat,alamat,lat,lng,colokan_min,noise_level,fasilitas_inklusif,wifi,fasilitas_lainnya,foto_speedtest,status,user_id,dikirim_pada)
        VALUES(?,?,?,?,?,?,?,?,?,?,'PENDING',?,?)`,
        p.nama_tempat, p.alamat, p.lat, p.lng, p.colokan_min, p.noise_level, p.fasilitas_inklusif, p.wifi, p.fasilitas_lainnya, p.foto_speedtest, user.id, now);
      rec = await tq.get('SELECT * FROM kontribusi WHERE id=?', r.lastInsertRowid);
      if (key) await tq.run('INSERT INTO idempotency(key,user_id,fingerprint,kontribusi_id,created_at) VALUES(?,?,?,?,?)', key, user.id, fp, rec.id, now);
    });
    sendJson(res, 201, success('Terima kasih! Kontribusi Anda berhasil dikirim dan sedang menunggu moderasi.', kontribusiOut(rec)),
      replay ? { 'Idempotency-Replayed': 'true' } : {});
  };

  const listKontribusiSaya = async ({ res, query: queryParams, user }) => {
    const f = {}, where = ['user_id=?', 'deleted_at IS NULL'], args = [user.id];
    const { page, limit } = paging(queryParams, f, 10);
    if (!blank(queryParams.status)) {
      if (!STATUS.includes(queryParams.status)) f.status = `Pilih: ${STATUS.join(', ')}`;
      else { where.push('status=?'); args.push(queryParams.status); }
    }
    if (Object.keys(f).length) fail422('Periksa filter status kontribusi Anda.', f);
    const w = `WHERE ${where.join(' AND ')}`;
    const total = Number((await q.get(`SELECT COUNT(*) c FROM kontribusi ${w}`, ...args)).c);
    const rows = await q.all(`SELECT * FROM kontribusi ${w}
      ORDER BY dikirim_pada DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit, (page - 1) * limit);
    sendJson(res, 200, success(total ? 'Berhasil mengambil status kontribusi Anda.' : 'Belum ada kontribusi.', rows.map(kontribusiOut), meta(page, limit, total)));
  };

  const listAntrean = async ({ res, query: queryParams }) => {
    const f = {}, where = ['k.deleted_at IS NULL'], args = [];
    const { page, limit } = paging(queryParams, f, 10);
    let status = 'PENDING';
    const isProcessed = queryParams.status === 'PROCESSED';
    if (!blank(queryParams.status) && !isProcessed) {
      if (!STATUS.includes(queryParams.status)) f.status = `Pilih: ${STATUS.join(', ')}`;
      else status = queryParams.status;
    }
    if (isProcessed) {
      where.push("k.status IN ('APPROVED','REJECTED','REVISION_NEEDED')");
    } else {
      where.push('k.status = ?');
      args.push(status);
    }
    if (!blank(queryParams.q)) {
      const s = String(queryParams.q).trim();
      if (s.length < 2 || s.length > 60) f.q = 'Panjang pencarian 2–60 karakter';
      else { where.push("(k.nama_tempat LIKE ? ESCAPE '\\' OR u.nama LIKE ? ESCAPE '\\')"); args.push(like(s), like(s)); }
    }
    const dir = dirOf(queryParams, f, isProcessed ? 'desc' : 'asc');
    if (!blank(queryParams.sort) && queryParams.sort !== 'dikirim_pada') f.sort = 'Pilih: dikirim_pada';
    if (Object.keys(f).length) fail422('Periksa parameter antrean.', f);
    const w = where.join(' AND ');
    const total = Number((await q.get(`SELECT COUNT(*) c FROM kontribusi k JOIN users u ON u.id=k.user_id WHERE ${w}`, ...args)).c);
    const orderExpr = isProcessed ? `k.diproses_pada ${dir}, k.id ${dir}` : `k.dikirim_pada ${dir}, k.id ${dir}`;
    const rows = await q.all(`SELECT k.*, u.nama AS kontributor, a.nama AS diproses_oleh_nama FROM kontribusi k JOIN users u ON u.id=k.user_id LEFT JOIN users a ON a.id=k.diproses_oleh WHERE ${w}
      ORDER BY ${orderExpr} LIMIT ? OFFSET ?`, ...args, limit, (page - 1) * limit);
    sendJson(res, 200, success('Berhasil mengambil antrean kontribusi.', rows.map((r) => ({ ...kontribusiOut(r), kontributor: r.kontributor, diproses_oleh_nama: r.diproses_oleh_nama ?? null })), meta(page, limit, total)));
  };

  const patchAntrean = async ({ req, res, params, user }) => {
    const id = +params[0], b = await readBody(req), f = {};
    for (const k of Object.keys(b)) if (k !== 'status' && k !== 'catatan_admin') f[k] = 'Field ini tidak boleh diubah';
    if (!STATUS.includes(b.status)) f.status = `Pilih: ${STATUS.join(', ')}`;
    let catatan = null;
    if (!blank(b.catatan_admin)) { if (typeof b.catatan_admin !== 'string' || b.catatan_admin.trim().length > 500) f.catatan_admin = 'Maksimal 500 karakter'; else catatan = b.catatan_admin.trim(); }
    if (b.status === 'REJECTED' && !catatan && !f.catatan_admin) f.catatan_admin = 'Isi alasan penolakan';
    if (Object.keys(f).length) fail422('Perubahan status belum diproses. Periksa isian Anda.', f);
    const out = await q.tx(async (tq) => {
      const cur = await tq.get('SELECT * FROM kontribusi WHERE id=? AND deleted_at IS NULL', id);
      if (!cur) throw new ApiError(404, 'NOT_FOUND', 'Kontribusi tidak ditemukan.');
      if (cur.status !== 'PENDING') throw new ApiError(409, 'STATE_CONFLICT', `Status kontribusi sudah diubah (saat ini ${cur.status}). Muat ulang antrean.`);
      if (b.status === 'PENDING') throw new ApiError(409, 'STATE_CONFLICT', 'Transisi status ke PENDING tidak diizinkan.');
      const now = new Date().toISOString();
      const r = await tq.run(`UPDATE kontribusi SET status=?, catatan_admin=?, diproses_oleh=?, diproses_pada=? WHERE id=? AND status='PENDING'`,
        b.status, catatan, user.id, now, id);
      if (r.changes !== 1) throw new ApiError(409, 'STATE_CONFLICT', 'Status kontribusi sudah diubah oleh admin lain.');
      if (b.status === 'APPROVED') // BR-01: tampil publik hanya setelah Terverifikasi
        await tq.run('INSERT INTO tempat(nama_tempat,alamat,lat,lng,colokan_min,noise_level,fasilitas_inklusif,wifi,fasilitas_lainnya,foto_speedtest,kontribusi_id,diperbarui_pada) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
          cur.nama_tempat, cur.alamat, cur.lat, cur.lng, cur.colokan_min, cur.noise_level, cur.fasilitas_inklusif, cur.wifi, cur.fasilitas_lainnya, cur.foto_speedtest, cur.id, now);
      return tq.get('SELECT * FROM kontribusi WHERE id=?', id);
    });
    const msg = { APPROVED: 'Kontribusi disetujui — kini tampil di publik.', REJECTED: 'Kontribusi ditolak.', REVISION_NEEDED: 'Kontribusi dikembalikan untuk revisi.' }[b.status];
    sendJson(res, 200, success(msg, { ...kontribusiOut(out), diproses_pada: out.diproses_pada }));
  };

  const uploadSpeedtest = async ({ req, res }) => {
    const body = await readBody(req, Math.ceil(MAX_IMAGE_SIZE * 4 / 3) + 16384);
    const fields = {};
    if (typeof body.mime_type !== 'string' || !Object.hasOwn(IMAGE_TYPES, body.mime_type)) fields.mime_type = 'Gunakan gambar JPEG, PNG, atau WebP.';
    if (typeof body.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.data)) fields.data = 'Data gambar tidak valid.';
    if (Object.keys(fields).length) fail422('Foto speedtest belum dapat diunggah.', fields);
    const data = Buffer.from(body.data, 'base64');
    if (data.length > MAX_IMAGE_SIZE) fail422('Ukuran foto maksimal 3 MiB.', { data: 'Ukuran foto maksimal 3 MiB.' });
    if (!imageIsValid(body.mime_type, data)) fail422('Isi file tidak sesuai format gambar.', { data: 'Unggah file JPEG, PNG, atau WebP yang valid.' });
    const id = crypto.randomUUID();
    const extension = IMAGE_TYPES[body.mime_type];
    await fs.mkdir(uploadDir, { recursive: true });
    await fs.writeFile(path.join(uploadDir, `${id}.${extension}`), data, { flag: 'wx', mode: 0o640 });
    sendJson(res, 201, success('Foto speedtest berhasil diunggah.', { foto_speedtest: `/api/v1/uploads/speedtest/${id}.${extension}` }));
  };

  const getSpeedtest = async ({ res, params }) => {
    const [id, extension] = params;
    const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[extension];
    try {
      const data = await fs.readFile(path.join(uploadDir, `${id}.${extension}`));
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
      res.end(data);
    } catch (error) {
      if (error.code === 'ENOENT') throw new ApiError(404, 'NOT_FOUND', 'Foto speedtest tidak ditemukan.');
      throw error;
    }
  };

  // ---------- router ----------
  const R = (method, re, auth, fn) => ({ method, re, auth, fn });
  const routes = [
    R('GET', /^\/health$/, null, ({ res }) => sendJson(res, 200, success('OK', { uptime: process.uptime() }))),
    R('POST', /^\/api\/v1\/auth\/register$/, null, registerUser),
    R('POST', /^\/api\/v1\/auth\/login$/, null, login),
    R('GET', /^\/api\/v1\/tempat$/, null, listTempat),
    R('GET', /^\/api\/v1\/tempat\/(\d+)\/ulasan$/, null, listUlasan),
    R('GET', /^\/api\/v1\/tempat\/(\d+)\/ulasan\/saya$/, 'ANY', getUlasanSaya),
    R('PUT', /^\/api\/v1\/tempat\/(\d+)\/ulasan$/, 'ANY', saveUlasan),
    R('GET', /^\/api\/v1\/tempat\/(\d+)$/, null, getTempat),
    R('POST', /^\/api\/v1\/upload\/speedtest$/, 'ANY', uploadSpeedtest),
    R('GET', /^\/api\/v1\/uploads\/speedtest\/([0-9a-f-]{36})\.(jpg|png|webp)$/, null, getSpeedtest),
    R('POST', /^\/api\/v1\/kontribusi$/, 'ANY', createKontribusi),
    R('GET', /^\/api\/v1\/kontribusi\/saya$/, 'ANY', listKontribusiSaya),
    R('GET', /^\/api\/v1\/admin\/antrean$/, 'ADMIN', listAntrean),
    R('PATCH', /^\/api\/v1\/admin\/antrean\/(\d+)$/, 'ADMIN', patchAntrean),
  ];

  return async function handle(req, res) {
    const t0 = Date.now();
    const cors = { 'Access-Control-Allow-Origin': corsOrigin, 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
    const origWrite = res.writeHead.bind(res);
    res.writeHead = (s, h) => origWrite(s, { ...cors, ...h });
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,Idempotency-Key',
          'Access-Control-Expose-Headers': 'Idempotency-Replayed', 'Access-Control-Max-Age': '600' });
        return res.end();
      }
      const url = new URL(req.url, 'http://localhost');
      const q = {}; for (const [k, v] of url.searchParams) if (!(k in q)) q[k] = v; // nilai pertama menang
      const matches = routes.map((r) => ({ r, m: r.re.exec(url.pathname) })).filter((x) => x.m);
      if (!matches.length) throw new ApiError(404, 'NOT_FOUND', 'Endpoint tidak ditemukan.');
      const hit = matches.find((x) => x.r.method === req.method);
      if (!hit) { res.setHeader('Allow', matches.map((x) => x.r.method).join(', ')); throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method tidak diizinkan untuk endpoint ini.'); }
      const ctx = { req, res, query: q, params: hit.m.slice(1), ip: req.socket.remoteAddress || '-' };
      if (hit.r.auth) { // 401 -> 403 diperiksa SEBELUM body dibaca/divalidasi
        ctx.user = await authenticate(req);
        if (hit.r.auth === 'ADMIN' && ctx.user.role !== 'ADMIN') throw new ApiError(403, 'FORBIDDEN', 'Anda tidak punya izin untuk aksi ini.');
      }
      await hit.r.fn(ctx);
    } catch (e) {
      if (!(e instanceof ApiError)) { console.error('[ERROR]', e); e = new ApiError(500, 'INTERNAL_ERROR', 'Terjadi gangguan pada sistem. Silakan coba beberapa saat lagi.'); }
      const h = e.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {};
      if (e.status === 413) h.Connection = 'close';
      if (!res.headersSent) sendJson(res, e.status, errorBody(e), h);
    } finally { if (log) console.log(`${req.method} ${req.url.split('?')[0]} ${res.statusCode} ${Date.now() - t0}ms`); }
  };
}
module.exports = { createApp };
