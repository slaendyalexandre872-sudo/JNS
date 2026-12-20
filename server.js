'use strict';
/**
 * JNS : serveur (API + temps réel + fichiers du site)
 * Messages texte uniquement : messages privés et groupes.
 * Base de données : libSQL (fichier local, ou Turso en ligne avec TURSO_DATABASE_URL).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');
const bcrypt = require('bcryptjs');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MIN_AGE = 13;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- Secret de signature ---------- */
function loadSecret() {
  if (process.env.JNS_SECRET) return process.env.JNS_SECRET;
  const file = path.join(DATA_DIR, 'secret.key');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const s = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(file, s, { mode: 0o600 });
    return s;
  }
}
const SECRET = loadSecret();
const DUMMY_HASH = bcrypt.hashSync('jns-dummy-password', 10);

/* ---------- Base de données ---------- */
const client = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:' + path.join(DATA_DIR, 'jns.db'),
  authToken: process.env.TURSO_AUTH_TOKEN || undefined
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nom TEXT NOT NULL,
  prenom TEXT NOT NULL,
  telephone TEXT NOT NULL UNIQUE,
  age INTEGER NOT NULL,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK (type IN ('private','group')),
  name TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  pair_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  last_read_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  sender_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id);
`;

/** Exécute une requête et renvoie les lignes (objets simples). */
async function all(sql, args) {
  const rs = await client.execute({ sql, args: args || [] });
  return rs.rows.map((r) => {
    const o = {};
    rs.columns.forEach((c, i) => (o[c] = r[i]));
    return o;
  });
}
const one = async (sql, args) => (await all(sql, args))[0] || null;
async function run(sql, args) {
  const rs = await client.execute({ sql, args: args || [] });
  return { id: rs.lastInsertRowid == null ? null : Number(rs.lastInsertRowid), changes: rs.rowsAffected };
}

const USER_COLS = 'id, nom, prenom, telephone, age, created_at';
const getUser = (id) => one(`SELECT ${USER_COLS} FROM users WHERE id = ?`, [id]);
const getConv = (id) => one('SELECT * FROM conversations WHERE id = ?', [id]);
const isMember = async (cid, uid) => !!(await one('SELECT 1 AS x FROM members WHERE conversation_id = ? AND user_id = ?', [cid, uid]));
const memberIds = async (cid) => (await all('SELECT user_id FROM members WHERE conversation_id = ?', [cid])).map((r) => r.user_id);
const getMembers = (cid) =>
  all('SELECT u.id, u.prenom, u.nom FROM members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ? ORDER BY u.prenom, u.nom', [cid]);
async function usersExist(ids) {
  if (!ids.length) return [];
  return all(`SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
}

/* ---------- Utilitaires ---------- */
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}
const fail = (res, status, message) => sendJson(res, status, { error: message });

function readJson(req, limit = 20 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Requête trop grande.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch {
        reject(Object.assign(new Error('Données invalides.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const f = req.headers['x-forwarded-for'];
    if (f) return String(f).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

const buckets = new Map();
function allow(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) {
    b = { count: 0, reset: now + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;
  return b.count <= max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
}, 60 * 1000).unref();

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verify(token) {
  if (typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p && p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}
async function userFromToken(token) {
  const p = verify(token);
  return p ? await getUser(p.uid) : null;
}
async function authUser(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return m ? userFromToken(m[1]) : null;
}

/** Numéro de téléphone : garde + et chiffres. 8 chiffres = numéro haïtien (+509). */
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.replace(/[^\d+]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (/^\d{8}$/.test(s)) s = '+509' + s;
  if (!/^\+\d{8,15}$/.test(s)) return null;
  return s;
}
const cleanName = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');
const maskPhone = (p) => '••••' + p.slice(-2);
const initialsOf = (prenom, nom) => ((prenom[0] || '') + (nom[0] || '')).toUpperCase();
function groupInitials(name) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const s = words.length > 1 ? words[0][0] + words[1][0] : name.trim().slice(0, 2);
  return s.toUpperCase();
}
const publicUser = (u) => ({ id: u.id, prenom: u.prenom, nom: u.nom, initials: initialsOf(u.prenom, u.nom) });
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

function messageJson(m) {
  return {
    id: m.id,
    conversationId: m.conversation_id,
    senderId: m.sender_id,
    senderName: m.sender_name,
    text: m.text,
    createdAt: m.created_at
  };
}
const MSG_SELECT = `SELECT m.id, m.conversation_id, m.sender_id, m.text, m.created_at, u.prenom AS sender_name
  FROM messages m JOIN users u ON u.id = m.sender_id`;

/** Conversations d'une personne (ou une seule) : 2 requêtes au total, même pour une longue liste. */
async function conversationsFor(meId, onlyId) {
  const rows = await all(
    `SELECT c.id, c.type, c.name, c.created_at,
       (SELECT COUNT(*) FROM members x WHERE x.conversation_id = c.id) AS member_count,
       (SELECT u.id FROM members m2 JOIN users u ON u.id = m2.user_id WHERE m2.conversation_id = c.id AND m2.user_id != :me LIMIT 1) AS o_id,
       (SELECT u.prenom FROM members m2 JOIN users u ON u.id = m2.user_id WHERE m2.conversation_id = c.id AND m2.user_id != :me LIMIT 1) AS o_prenom,
       (SELECT u.nom FROM members m2 JOIN users u ON u.id = m2.user_id WHERE m2.conversation_id = c.id AND m2.user_id != :me LIMIT 1) AS o_nom,
       (SELECT MAX(id) FROM messages WHERE conversation_id = c.id) AS last_id,
       (SELECT COUNT(*) FROM messages z WHERE z.conversation_id = c.id AND z.sender_id != :me AND z.id > me.last_read_id) AS unread
     FROM conversations c
     JOIN members me ON me.conversation_id = c.id AND me.user_id = :me
     WHERE (:cid IS NULL OR c.id = :cid)`,
    { me: meId, cid: onlyId == null ? null : onlyId }
  );
  const lastIds = rows.map((r) => r.last_id).filter(Boolean);
  const lastMap = new Map();
  if (lastIds.length) {
    const msgs = await all(`${MSG_SELECT} WHERE m.id IN (${lastIds.map(() => '?').join(',')})`, lastIds);
    for (const m of msgs) lastMap.set(m.id, messageJson(m));
  }
  return rows.map((c) => {
    const isPrivate = c.type === 'private';
    return {
      id: c.id,
      type: c.type,
      name: isPrivate ? (c.o_id ? `${c.o_prenom} ${c.o_nom}` : 'Utilisateur') : c.name,
      initials: isPrivate ? (c.o_id ? initialsOf(c.o_prenom, c.o_nom) : '?') : groupInitials(c.name || 'Groupe'),
      otherId: isPrivate ? c.o_id : null,
      memberCount: isPrivate ? 2 : c.member_count,
      unread: c.unread,
      createdAt: c.created_at,
      lastMessage: c.last_id ? lastMap.get(c.last_id) || null : null
    };
  });
}
const conversationFor = async (meId, id) => (await conversationsFor(meId, id))[0] || null;

/* ---------- Temps réel (WebSocket) ---------- */
const sockets = new Map(); // userId -> Set<ws>
function pushTo(userIds, payload) {
  const data = JSON.stringify(payload);
  for (const id of userIds) {
    const set = sockets.get(id);
    if (!set) continue;
    for (const ws of set) if (ws.readyState === 1) ws.send(data);
  }
}

/* ---------- Création de conversations ---------- */
async function createPrivate(a, b) {
  const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
  const find = () => one('SELECT * FROM conversations WHERE pair_key = ?', [key]);
  const existing = await find();
  if (existing) return { conv: existing, created: false };
  const tx = await client.transaction('write');
  try {
    const ins = await tx.execute({
      sql: 'INSERT INTO conversations (type, name, created_by, pair_key, created_at) VALUES (?,?,?,?,?)',
      args: ['private', null, a, key, Date.now()]
    });
    const id = Number(ins.lastInsertRowid);
    await tx.execute({ sql: 'INSERT INTO members (conversation_id, user_id) VALUES (?,?)', args: [id, a] });
    await tx.execute({ sql: 'INSERT INTO members (conversation_id, user_id) VALUES (?,?)', args: [id, b] });
    await tx.commit();
    return { conv: await getConv(id), created: true };
  } catch (e) {
    try {
      await tx.rollback();
    } catch {}
    const again = await find(); // création simultanée par l'autre personne
    if (again) return { conv: again, created: false };
    throw e;
  } finally {
    tx.close();
  }
}

async function createGroup(creatorId, name, ids) {
  const tx = await client.transaction('write');
  try {
    const ins = await tx.execute({
      sql: 'INSERT INTO conversations (type, name, created_by, pair_key, created_at) VALUES (?,?,?,?,?)',
      args: ['group', name, creatorId, null, Date.now()]
    });
    const id = Number(ins.lastInsertRowid);
    for (const uid of [creatorId, ...ids]) {
      await tx.execute({ sql: 'INSERT OR IGNORE INTO members (conversation_id, user_id) VALUES (?,?)', args: [id, uid] });
    }
    await tx.commit();
    return await getConv(id);
  } catch (e) {
    try {
      await tx.rollback();
    } catch {}
    throw e;
  } finally {
    tx.close();
  }
}

/* ---------- API ---------- */
async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  let m;

  if (method === 'GET' && p === '/api/health') return sendJson(res, 200, { ok: true });

  /* Enregistrement */
  if (method === 'POST' && p === '/api/signup') {
    if (!allow(`signup:${clientIp(req)}`, 10, 60 * 60 * 1000))
      return fail(res, 429, 'Trop de tentatives. Réessaie plus tard.');
    const b = await readJson(req);
    const nom = cleanName(b.nom);
    const prenom = cleanName(b.prenom);
    const telephone = normalizePhone(b.telephone);
    const age = Number(b.age);
    const motdepasse = typeof b.motdepasse === 'string' ? b.motdepasse : '';
    if (!nom || nom.length > 40) return fail(res, 400, 'Entre ton nom (40 caractères maximum).');
    if (!prenom || prenom.length > 40) return fail(res, 400, 'Entre ton prénom (40 caractères maximum).');
    if (!telephone) return fail(res, 400, 'Numéro de téléphone invalide.');
    if (!Number.isInteger(age) || age < 1 || age > 120) return fail(res, 400, 'Âge invalide.');
    if (age < MIN_AGE) return fail(res, 400, `Tu dois avoir au moins ${MIN_AGE} ans pour utiliser JNS.`);
    if (motdepasse.length < 6 || motdepasse.length > 72)
      return fail(res, 400, 'Le mot de passe doit avoir entre 6 et 72 caractères.');
    if (await one('SELECT 1 AS x FROM users WHERE telephone = ?', [telephone]))
      return fail(res, 409, 'Ce numéro est déjà utilisé.');
    const hash = await bcrypt.hash(motdepasse, 10);
    let id;
    try {
      id = (await run('INSERT INTO users (nom, prenom, telephone, age, pass_hash, created_at) VALUES (?,?,?,?,?,?)', [
        nom, prenom, telephone, age, hash, Date.now()
      ])).id;
    } catch {
      return fail(res, 409, 'Ce numéro est déjà utilisé.');
    }
    const user = await getUser(id);
    const token = sign({ uid: user.id, exp: Date.now() + TOKEN_TTL_MS });
    return sendJson(res, 201, { token, user });
  }

  /* Connexion */
  if (method === 'POST' && p === '/api/login') {
    const b = await readJson(req);
    const telephone = normalizePhone(b.telephone);
    const motdepasse = typeof b.motdepasse === 'string' ? b.motdepasse : '';
    const key = `login:${clientIp(req)}:${telephone || 'x'}`;
    if (!allow(key, 8, 15 * 60 * 1000)) return fail(res, 429, 'Trop de tentatives. Réessaie dans quelques minutes.');
    const row = telephone ? await one('SELECT id, pass_hash FROM users WHERE telephone = ?', [telephone]) : null;
    // Même travail dans les deux cas pour ne pas révéler si le numéro existe.
    const ok = await bcrypt.compare(motdepasse.slice(0, 72), row ? row.pass_hash : DUMMY_HASH);
    if (!row || !ok) return fail(res, 401, 'Numéro ou mot de passe incorrect.');
    const user = await getUser(row.id);
    const token = sign({ uid: user.id, exp: Date.now() + TOKEN_TTL_MS });
    return sendJson(res, 200, { token, user });
  }

  /* Tout le reste demande d'être connecté */
  const me = await authUser(req);
  if (!me) return fail(res, 401, 'Connexion requise.');

  if (method === 'GET' && p === '/api/me') return sendJson(res, 200, { user: me });

  /* Rechercher des personnes */
  if (method === 'GET' && p === '/api/users') {
    if (!allow(`search:${me.id}`, 60, 60 * 1000)) return fail(res, 429, 'Trop de recherches. Attends un peu.');
    const term = (url.searchParams.get('q') || '').trim().slice(0, 60);
    if (term.length < 2) return sendJson(res, 200, { users: [] });
    const like = '%' + term.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const rows = await all(
      `SELECT id, prenom, nom, telephone FROM users
       WHERE id != :me AND (
         (prenom || ' ' || nom) LIKE :like ESCAPE '\\' OR
         (nom || ' ' || prenom) LIKE :like ESCAPE '\\' OR
         telephone = :phone
       ) ORDER BY prenom, nom LIMIT 20`,
      { me: me.id, like, phone: normalizePhone(term) || '' }
    );
    return sendJson(res, 200, { users: rows.map((u) => ({ ...publicUser(u), phoneHint: maskPhone(u.telephone) })) });
  }

  /* Liste des conversations */
  if (method === 'GET' && p === '/api/conversations') {
    const list = await conversationsFor(me.id, null);
    list.sort((a, b) => (b.lastMessage ? b.lastMessage.createdAt : b.createdAt) - (a.lastMessage ? a.lastMessage.createdAt : a.createdAt));
    return sendJson(res, 200, { conversations: list });
  }

  /* Ouvrir (ou créer) un message privé */
  if (method === 'POST' && p === '/api/conversations/private') {
    const b = await readJson(req);
    const otherId = toId(b.userId);
    if (!otherId || otherId === me.id || !(await getUser(otherId))) return fail(res, 400, 'Personne introuvable.');
    const { conv, created } = await createPrivate(me.id, otherId);
    if (created) pushTo([me.id, otherId], { type: 'conversation', conversationId: conv.id });
    return sendJson(res, created ? 201 : 200, { conversation: await conversationFor(me.id, conv.id) });
  }

  /* Créer un groupe */
  if (method === 'POST' && p === '/api/groups') {
    if (!allow(`group:${me.id}`, 20, 60 * 60 * 1000)) return fail(res, 429, 'Trop de groupes créés. Réessaie plus tard.');
    const b = await readJson(req);
    const name = cleanName(b.name);
    if (!name || name.length > 50) return fail(res, 400, 'Donne un nom au groupe (50 caractères maximum).');
    const raw = Array.isArray(b.memberIds) ? b.memberIds : [];
    const ids = [...new Set(raw.map(toId).filter((x) => x && x !== me.id))].slice(0, 100);
    if (!ids.length) return fail(res, 400, 'Ajoute au moins une personne au groupe.');
    if ((await usersExist(ids)).length !== ids.length) return fail(res, 400, 'Une des personnes est introuvable.');
    const conv = await createGroup(me.id, name, ids);
    pushTo([me.id, ...ids], { type: 'conversation', conversationId: conv.id });
    return sendJson(res, 201, { conversation: await conversationFor(me.id, conv.id) });
  }

  /* Détails d'une conversation */
  if (method === 'GET' && (m = /^\/api\/conversations\/(\d+)$/.exec(p))) {
    const id = Number(m[1]);
    const conversation = await conversationFor(me.id, id);
    if (!conversation) return fail(res, 404, 'Conversation introuvable.');
    return sendJson(res, 200, { conversation, members: (await getMembers(id)).map(publicUser) });
  }

  /* Ajouter des membres à un groupe (créateur seulement) */
  if (method === 'POST' && (m = /^\/api\/groups\/(\d+)\/members$/.exec(p))) {
    const id = Number(m[1]);
    const conv = await getConv(id);
    if (!conv || conv.type !== 'group' || !(await isMember(id, me.id))) return fail(res, 404, 'Groupe introuvable.');
    if (conv.created_by !== me.id) return fail(res, 403, 'Seul le créateur du groupe peut ajouter des personnes.');
    const b = await readJson(req);
    const ids = [...new Set((Array.isArray(b.userIds) ? b.userIds : []).map(toId).filter(Boolean))];
    if (!ids.length || (await usersExist(ids)).length !== ids.length) return fail(res, 400, 'Personne introuvable.');
    if ((await memberIds(id)).length + ids.length > 200) return fail(res, 400, 'Groupe trop grand (200 membres maximum).');
    for (const uid of ids) await run('INSERT OR IGNORE INTO members (conversation_id, user_id) VALUES (?,?)', [id, uid]);
    pushTo(await memberIds(id), { type: 'conversation', conversationId: id });
    return sendJson(res, 200, { members: (await getMembers(id)).map(publicUser) });
  }

  /* Lire les messages */
  if (method === 'GET' && (m = /^\/api\/conversations\/(\d+)\/messages$/.exec(p))) {
    const id = Number(m[1]);
    if (!(await isMember(id, me.id))) return fail(res, 404, 'Conversation introuvable.');
    const before = toId(url.searchParams.get('before'));
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 100);
    const rows = (
      await all(`${MSG_SELECT} WHERE m.conversation_id = ? AND (? IS NULL OR m.id < ?) ORDER BY m.id DESC LIMIT ?`, [
        id, before, before, limit
      ])
    ).reverse();
    return sendJson(res, 200, { messages: rows.map(messageJson), hasMore: rows.length === limit });
  }

  /* Envoyer un message */
  if (method === 'POST' && (m = /^\/api\/conversations\/(\d+)\/messages$/.exec(p))) {
    const id = Number(m[1]);
    if (!(await isMember(id, me.id))) return fail(res, 404, 'Conversation introuvable.');
    if (!allow(`msg:${me.id}`, 60, 60 * 1000)) return fail(res, 429, 'Tu envoies trop vite. Attends un instant.');
    const b = await readJson(req);
    const text = typeof b.text === 'string' ? b.text.replace(/\r\n/g, '\n').trim() : '';
    if (!text) return fail(res, 400, 'Message vide.');
    if (text.length > 2000) return fail(res, 400, 'Message trop long (2000 caractères maximum).');
    const mid = (await run('INSERT INTO messages (conversation_id, sender_id, text, created_at) VALUES (?,?,?,?)', [
      id, me.id, text, Date.now()
    ])).id;
    await run('UPDATE members SET last_read_id = MAX(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?', [mid, id, me.id]);
    const message = messageJson(await one(`${MSG_SELECT} WHERE m.id = ?`, [mid]));
    pushTo(await memberIds(id), { type: 'message', message });
    return sendJson(res, 201, { message });
  }

  /* Marquer comme lu */
  if (method === 'POST' && (m = /^\/api\/conversations\/(\d+)\/read$/.exec(p))) {
    const id = Number(m[1]);
    if (!(await isMember(id, me.id))) return fail(res, 404, 'Conversation introuvable.');
    await run(
      'UPDATE members SET last_read_id = COALESCE((SELECT MAX(id) FROM messages WHERE conversation_id = ?), 0) WHERE conversation_id = ? AND user_id = ?',
      [id, id, me.id]
    );
    return sendJson(res, 200, { ok: true });
  }

  return fail(res, 404, 'Introuvable.');
}

/* ---------- Fichiers du site ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY'
};

// Les fichiers du site peuvent être dans public/ OU directement à côté de server.js (envoi simplifié sur GitHub).
const WEB_FILES = new Set(['index.html', 'style.css', 'app.js', 'logo.png', 'manifest.webmanifest']);
function resolveWeb(rel) {
  const out = [];
  const inPublic = path.normalize(path.join(PUBLIC_DIR, rel));
  if (inPublic.startsWith(PUBLIC_DIR + path.sep)) out.push(inPublic);
  const name = rel.replace(/^\//, '');
  // Seuls ces 5 noms exacts sont servis depuis le dossier principal (jamais server.js, package.json...).
  if (WEB_FILES.has(name)) out.push(path.join(__dirname, name));
  return out;
}
function firstFile(list, done) {
  if (!list.length) return done(null);
  fs.stat(list[0], (err, st) => (!err && st.isFile() ? done(list[0]) : firstFile(list.slice(1), done)));
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400);
    return res.end();
  }
  if (rel === '/') rel = '/index.html';
  firstFile(resolveWeb(rel), (file) => {
    if (file) return sendFile(req, res, file);
    // Toute autre adresse sans extension affiche l'application (une seule page)
    if (!path.extname(rel)) {
      return firstFile(resolveWeb('/index.html'), (idx) => {
        if (idx) return sendFile(req, res, idx);
        res.writeHead(404, SECURITY_HEADERS);
        res.end('Introuvable');
      });
    }
    res.writeHead(404, SECURITY_HEADERS);
    res.end('Introuvable');
  });
}
function sendFile(req, res, file) {
  const ext = path.extname(file).toLowerCase();
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.png' ? 'public, max-age=86400' : 'no-cache'
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

/* ---------- Serveur ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (e) {
    if (e && e.status) return fail(res, e.status, e.message);
    console.error(e);
    if (!res.headersSent) fail(res, 500, 'Erreur du serveur.');
    else res.end();
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });
server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://localhost').pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.userId = null;
  // Le client doit s'identifier dans les 10 secondes.
  const authTimer = setTimeout(() => ws.userId || ws.close(4001, 'auth'), 10 * 1000);
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', async (raw) => {
    if (ws.userId || ws.authenticating) return;
    ws.authenticating = true;
    try {
      const msg = JSON.parse(raw.toString());
      const user = msg && msg.type === 'auth' ? await userFromToken(msg.token) : null;
      if (!user) return ws.close(4001, 'auth');
      if (ws.readyState !== 1) return;
      ws.userId = user.id;
      if (!sockets.has(user.id)) sockets.set(user.id, new Set());
      sockets.get(user.id).add(ws);
      ws.send(JSON.stringify({ type: 'ready' }));
    } catch {
      ws.close(4002, 'bad');
    }
  });
  ws.on('close', () => {
    clearTimeout(authTimer);
    if (ws.userId && sockets.has(ws.userId)) {
      sockets.get(ws.userId).delete(ws);
      if (!sockets.get(ws.userId).size) sockets.delete(ws.userId);
    }
  });
  ws.on('error', () => {});
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30 * 1000).unref();

function shutdown() {
  server.close(() => {
    client.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

(async () => {
  await client.executeMultiple(SCHEMA);
  server.listen(PORT, () => console.log(`JNS est en marche sur http://localhost:${PORT}`));
})().catch((e) => {
  console.error('Impossible de démarrer :', e.message);
  process.exit(1);
});
