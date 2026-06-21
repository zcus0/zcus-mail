import PostalMime from 'postal-mime';

// Module-level memoization. Worker isolates hidup lama, jadi schema bootstrap
// cukup dilakukan sekali per isolate (bukan per request). Hemat banyak D1 read
// di endpoint yang dipanggil auto-refresh tiap beberapa detik.
let schemaReady = false;
let bootstrapReady = false;
let adminSettingsCache = { value: null, expires: 0 };
const ADMIN_SETTINGS_TTL_MS = 10_000; // cache 10 detik per isolate

async function ensureSchemaOnce(env) {
  if (schemaReady) return;
  await ensureAuthSchema(env);
  schemaReady = true;
}

async function ensureBootstrapOnce(env) {
  if (bootstrapReady) return;
  await ensureBootstrapAdmin(env);
  bootstrapReady = true;
}

async function getAdminSettingsCached(env) {
  const now = Date.now();
  if (adminSettingsCache.expires > now && adminSettingsCache.value) {
    return adminSettingsCache.value;
  }
  const value = await getAdminSettings(env);
  adminSettingsCache = { value, expires: now + ADMIN_SETTINGS_TTL_MS };
  return value;
}

function escapeHtml(value = '') {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function cleanEmailBody(value = '') {
  const raw = String(value)
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u2000-\u200f\u2028-\u202f\u205f\u2060-\u206f\ufeff]/g, '')
    .replace(/&shy;/gi, '')
    .replace(/[ \t]{3,}/g, '  ')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();

  return normalizeAsciiEmail(raw);
}

function normalizeAsciiEmail(value = '') {
  const lines = String(value).split('\n');
  const asciiBoxLines = lines.filter((line) => /^[\s+\-|]+$/.test(line) || (line.includes('|') && (line.match(/[|+\-]/g) || []).length > line.length * 0.25));

  if (asciiBoxLines.length < 4) {
    return value;
  }

  const cleaned = lines
    .map((line) => line
      .replace(/^\s*[+\-|\s]+$/, '')
      .replace(/[+\-]{2,}/g, ' ')
      .replace(/\|/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim())
    .filter(Boolean)
    .filter((line, index, arr) => arr.indexOf(line) === index)
    .join('\n');

  return cleaned || value;
}

function htmlToReadableText(value = '') {
  return String(value)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<a\b[^>]*href=["']?([^"' >]+)["']?[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#039;/g, "'")
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function previewText(value = '', size = 180) {
  const text = cleanEmailBody(value).replace(/\s+/g, ' ').trim();
  return text.length > size ? `${text.slice(0, size)}...` : text;
}

function sanitizeEmailHtml(value = '') {
  return String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, (match) => match.replace(/position\s*:\s*fixed/gi, 'position:absolute'))
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
    .replace(/javascript:/gi, '');
}

function formatDateTime(value = '') {
  if (!value) return '';
  const normalized = /Z$|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date).replace('.', ':') + ' WIB';
}

function isValidMailbox(value) {
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(value);
}

function isValidApiEmail(value) {
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(value);
}

function isValidApiDomain(value) {
  return /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(value);
}

function getCookieValue(cookie = '', name = '') {
  return cookie
    .split(';')
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`))
    ?.slice(name.length + 1) || '';
}

function randomMailbox() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const local = [...bytes].map((byte) => (byte % 36).toString(36)).join('');
  return `${local}@zcus.biz.id`;
}

function randomMailboxLocalPart(length = 8) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((byte) => (byte % 36).toString(36)).join('');
}

function parseMailbox(url, cookie = '') {
  const cookieEmail = decodeURIComponent(getCookieValue(cookie, 'mailbox') || '').trim().toLowerCase();
  const queryEmail = (url.searchParams.get('email') || '').trim();

  if (queryEmail && isValidMailbox(queryEmail)) {
    return queryEmail.toLowerCase();
  }

  const parts = decodeURIComponent(url.pathname).split('/').filter(Boolean);
  const pathEmail = (parts.find((part) => part.includes('@')) || '').trim();

  if (pathEmail && isValidMailbox(pathEmail)) {
    return pathEmail.toLowerCase();
  }

  if (cookieEmail && isValidMailbox(cookieEmail)) {
    return cookieEmail;
  }

  return randomMailbox();
}

async function sha256(value) {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function ensureAdminSettingsTable(env) {
  await env.tempmail_db.prepare(
    `CREATE TABLE IF NOT EXISTS admin_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`
  ).run();
}

async function getAdminSettings(env) {
  await ensureAdminSettingsTable(env);
  const { results } = await env.tempmail_db.prepare('SELECT key, value FROM admin_settings').all();
  return Object.fromEntries((results || []).map((row) => [row.key, row.value]));
}

async function setAdminSetting(env, key, value) {
  await ensureAdminSettingsTable(env);
  await env.tempmail_db.prepare(
    `INSERT INTO admin_settings (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).bind(key, value).run();
}

async function ensureDomainsTable(env) {
  await env.tempmail_db.prepare(
    `CREATE TABLE IF NOT EXISTS domains (
      domain TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL DEFAULT 'active'
    )`
  ).run();

  try {
    await env.tempmail_db.prepare("ALTER TABLE domains ADD COLUMN status TEXT NOT NULL DEFAULT 'active'").run();
  } catch (error) {
    // ignore duplicate column error
  }
}

async function ensureUsersTable(env) {
  await env.tempmail_db.prepare(
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'active',
      provider TEXT NOT NULL DEFAULT 'password',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`
  ).run();
}

async function ensureSessionsTable(env) {
  await env.tempmail_db.prepare(
    `CREATE TABLE IF NOT EXISTS user_sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      ip TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`
  ).run();
}

async function ensureAuditLogsTable(env) {
  await env.tempmail_db.prepare(
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      actor_email TEXT,
      ip TEXT,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`
  ).run();
}

async function ensureAuthSchema(env) {
  await Promise.all([
    ensureUsersTable(env),
    ensureSessionsTable(env),
    ensureAuditLogsTable(env),
  ]);
}

async function logAudit(env, payload = {}) {
  await ensureAuditLogsTable(env);
  await env.tempmail_db.prepare(
    `INSERT INTO audit_logs (user_id, actor_email, ip, action, target, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
  ).bind(
    payload.userId || null,
    payload.actorEmail || '',
    payload.ip || '',
    payload.action || 'unknown',
    payload.target || '',
    payload.detail || ''
  ).run();
}

function getClientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '';
}

async function createUserSession(env, user, request) {
  await ensureSessionsTable(env);
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const token = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  await env.tempmail_db.prepare(
    `INSERT INTO user_sessions (token, user_id, ip, user_agent, expires_at)
     VALUES (?, ?, ?, ?, datetime('now', '+7 day'))`
  ).bind(token, user.id, getClientIp(request), request.headers.get('user-agent') || '').run();
  return token;
}

async function getUserFromSession(env, request) {
  await ensureSessionsTable(env);
  const cookie = request.headers.get('cookie') || '';
  const token = decodeURIComponent(getCookieValue(cookie, 'user_session') || '').trim();
  if (!token) return null;

  const { results } = await env.tempmail_db.prepare(
    `SELECT u.id, u.email, u.username, u.role, u.status, u.provider
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = ?
       AND datetime(s.expires_at) > datetime('now')
     LIMIT 1`
  ).bind(token).all();

  const user = (results || [])[0] || null;
  if (!user || user.status !== 'active') return null;
  return { ...user, sessionToken: token };
}

async function invalidateSession(env, token = '') {
  if (!token) return;
  await ensureSessionsTable(env);
  await env.tempmail_db.prepare('DELETE FROM user_sessions WHERE token = ?').bind(token).run();
}

async function listUsers(env) {
  await ensureUsersTable(env);
  const { results } = await env.tempmail_db.prepare(
    `SELECT id, email, username, role, status, provider, created_at
     FROM users
     ORDER BY created_at DESC
     LIMIT 500`
  ).all();
  return results || [];
}

async function setUserStatus(env, userId, status) {
  await ensureUsersTable(env);
  await env.tempmail_db.prepare(
    `UPDATE users
     SET status = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).bind(status, userId).run();
}

async function listAuditLogs(env) {
  await ensureAuditLogsTable(env);
  const { results } = await env.tempmail_db.prepare(
    `SELECT id, user_id, actor_email, ip, action, target, detail, created_at
     FROM audit_logs
     ORDER BY created_at DESC
     LIMIT 300`
  ).all();
  return results || [];
}

function extractMailSource(sender = '') {
  const email = String(sender || '').trim().toLowerCase();
  const domain = email.includes('@') ? email.split('@').pop() : email;
  const host = String(domain || '').replace(/^mail\./, '').replace(/^m\./, '').trim();
  const root = host.split('.').slice(0, -1).join('.') || host;
  const key = root.split('.').pop() || root;

  const aliases = {
    instagram: 'Instagram',
    facebook: 'Facebook',
    meta: 'Meta',
    tiktok: 'TikTok',
    github: 'GitHub',
    google: 'Google',
    discord: 'Discord',
    x: 'X',
    twitter: 'Twitter',
    kiro: 'Kiro',
  };

  return aliases[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : '-');
}

async function listMailActivity(env) {
  const { results } = await env.tempmail_db.prepare(
    `SELECT id, recipient, sender, subject, created_at
     FROM emails
     ORDER BY created_at DESC
     LIMIT 300`
  ).all();

  return (results || []).map((row) => {
    const mailbox = String(row.recipient || '').toLowerCase();
    return {
      ...row,
      mailbox,
      source: extractMailSource(row.sender || ''),
    };
  });
}

async function ensureBootstrapAdmin(env) {
  await ensureUsersTable(env);
  const adminEmail = (env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
  const adminPassword = env.BOOTSTRAP_ADMIN_PASSWORD || '';
  const adminUsername = (env.BOOTSTRAP_ADMIN_USERNAME || 'admin').trim().toLowerCase();
  if (!adminEmail || !adminPassword) return;

  const passwordHash = await sha256(adminPassword);
  await env.tempmail_db.prepare(
    `INSERT INTO users (email, username, password_hash, role, status, provider, created_at, updated_at)
     VALUES (?, ?, ?, 'admin', 'active', 'password', datetime('now'), datetime('now'))
     ON CONFLICT(email) DO NOTHING`
  ).bind(adminEmail, adminUsername, passwordHash).run();
}

function getOauthConfig(env, provider, origin) {
  const configs = {
    google: {
      clientId: env.GOOGLE_CLIENT_ID || '',
      clientSecret: env.GOOGLE_CLIENT_SECRET || '',
      redirectUri: env.GOOGLE_REDIRECT_URI || `${origin}/auth/callback/google`,
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
      scope: 'openid email profile',
    },
    github: {
      clientId: env.GITHUB_CLIENT_ID || '',
      clientSecret: env.GITHUB_CLIENT_SECRET || '',
      redirectUri: env.GITHUB_REDIRECT_URI || `${origin}/auth/callback/github`,
      authUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      userUrl: 'https://api.github.com/user',
      emailsUrl: 'https://api.github.com/user/emails',
      scope: 'read:user user:email',
    },
    discord: {
      clientId: env.DISCORD_CLIENT_ID || '',
      clientSecret: env.DISCORD_CLIENT_SECRET || '',
      redirectUri: env.DISCORD_REDIRECT_URI || `${origin}/auth/callback/discord`,
      authUrl: 'https://discord.com/oauth2/authorize',
      tokenUrl: 'https://discord.com/api/oauth2/token',
      userUrl: 'https://discord.com/api/users/@me',
      scope: 'identify email',
    },
  };
  return configs[provider] || null;
}

function oauthState(provider) {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const nonce = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${provider}.${nonce}`;
}

async function fetchOauthToken(config, code) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
    redirect_uri: config.redirectUri,
    grant_type: 'authorization_code',
  });

  const res = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(data.error_description || data.error || 'OAuth token gagal.');
  return data.access_token;
}

async function fetchOauthProfile(provider, config, accessToken) {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: 'application/json',
    'user-agent': 'tempmail-worker',
  };

  const res = await fetch(config.userUrl, { headers });
  const profile = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Gagal mengambil profile OAuth.');

  if (provider === 'google') {
    return { email: String(profile.email || '').toLowerCase(), username: String(profile.email || '').split('@')[0] || `google_${profile.id}` };
  }

  if (provider === 'discord') {
    return { email: String(profile.email || '').toLowerCase(), username: String(profile.username || `discord_${profile.id}`).toLowerCase() };
  }

  if (provider === 'github') {
    let email = String(profile.email || '').toLowerCase();
    if (!email && config.emailsUrl) {
      const emailsRes = await fetch(config.emailsUrl, { headers });
      const emails = await emailsRes.json().catch(() => []);
      email = String((emails || []).find((item) => item.primary && item.verified)?.email || (emails || []).find((item) => item.verified)?.email || '').toLowerCase();
    }
    return { email, username: String(profile.login || `github_${profile.id}`).toLowerCase() };
  }

  return { email: '', username: '' };
}

async function upsertOauthUser(env, provider, profile) {
  await ensureUsersTable(env);
  const email = String(profile.email || '').trim().toLowerCase();
  const baseUsername = String(profile.username || email.split('@')[0] || provider).trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32) || provider;
  if (!isValidApiEmail(email)) throw new Error('Email OAuth tidak valid atau tidak tersedia.');

  const { results: existingRows } = await env.tempmail_db.prepare(
    `SELECT id, email, username, role, status, provider FROM users WHERE lower(email) = lower(?) LIMIT 1`
  ).bind(email).all();
  const existing = (existingRows || [])[0] || null;
  if (existing) return existing;

  let username = baseUsername;
  for (let index = 0; index < 10; index += 1) {
    try {
      await env.tempmail_db.prepare(
        `INSERT INTO users (email, username, password_hash, role, status, provider, created_at, updated_at)
         VALUES (?, ?, ?, 'user', 'active', ?, datetime('now'), datetime('now'))`
      ).bind(email, username, await sha256(`${provider}:${email}:${Date.now()}`), provider).run();
      break;
    } catch (error) {
      username = `${baseUsername}${index + 1}`.slice(0, 40);
      if (index === 9) throw error;
    }
  }

  const { results } = await env.tempmail_db.prepare(
    `SELECT id, email, username, role, status, provider FROM users WHERE lower(email) = lower(?) LIMIT 1`
  ).bind(email).all();
  return (results || [])[0];
}

async function addDomain(env, domain) {
  await ensureDomainsTable(env);
  await env.tempmail_db.prepare(
    `INSERT OR IGNORE INTO domains (domain, created_at, status)
     VALUES (lower(?), datetime('now'), 'active')`
  ).bind(domain).run();
}

async function updateDomain(env, oldDomain, newDomain) {
  await ensureDomainsTable(env);
  await env.tempmail_db.prepare(
    `UPDATE domains
     SET domain = lower(?)
     WHERE lower(domain) = lower(?)`
  ).bind(newDomain, oldDomain).run();
}

async function setDomainStatus(env, domain, status) {
  await ensureDomainsTable(env);
  await env.tempmail_db.prepare(
    `UPDATE domains
     SET status = ?
     WHERE lower(domain) = lower(?)`
  ).bind(status, domain).run();
}

async function deleteDomain(env, domain) {
  await ensureDomainsTable(env);
  await env.tempmail_db.prepare(
    `DELETE FROM domains
     WHERE lower(domain) = lower(?)`
  ).bind(domain).run();
}

async function getManagedDomains(env) {
  await ensureDomainsTable(env);
  const { results } = await env.tempmail_db.prepare(
    `SELECT domain, status, created_at
     FROM domains
     ORDER BY domain ASC`
  ).all();
  return results || [];
}

async function getDomains(env) {
  await ensureDomainsTable(env);
  const { results } = await env.tempmail_db.prepare(
    `SELECT domain FROM domains WHERE status = 'active'
     UNION
     SELECT lower(substr(recipient, instr(recipient, '@') + 1)) AS domain
     FROM emails
     WHERE instr(recipient, '@') > 0
       AND NOT EXISTS (
         SELECT 1 FROM domains d
         WHERE lower(d.domain) = lower(substr(emails.recipient, instr(emails.recipient, '@') + 1))
           AND d.status = 'disabled'
       )
     ORDER BY domain ASC`
  ).all();
  return (results || []).map((row) => row.domain).filter(Boolean);
}

async function getDomainStatus(env, domain) {
  await ensureDomainsTable(env);
  if (!isValidApiDomain(domain)) return null;
  const { results } = await env.tempmail_db.prepare(
    `SELECT status FROM domains
     WHERE lower(domain) = lower(?)
     LIMIT 1`
  ).bind(domain).all();
  return ((results || [])[0]?.status || null);
}

async function isDomainDisabled(env, domain) {
  const status = await getDomainStatus(env, domain);
  return status === 'disabled';
}

async function isDomainAllowed(env, domain) {
  const status = await getDomainStatus(env, domain);
  return status === 'active';
}

async function getRandomActiveDomain(env) {
  await ensureDomainsTable(env);
  const { results } = await env.tempmail_db.prepare(
    `SELECT domain FROM domains
     WHERE status = 'active'
     ORDER BY RANDOM()
     LIMIT 1`
  ).all();
  return (results || [])[0]?.domain || 'zcus.biz.id';
}

async function cloudflareApi(env, path) {
  const token = env.CF_API_TOKEN || '';
  if (!token) throw new Error('CF_API_TOKEN belum diset.');

  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    const message = data.errors?.[0]?.message || `Cloudflare API error ${res.status}`;
    throw new Error(message);
  }
  return data.result || [];
}

async function cloudflareApiPages(env, path) {
  const output = [];
  for (let page = 1; page <= 10; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const result = await cloudflareApi(env, `${path}${separator}page=${page}&per_page=100`);
    const rows = Array.isArray(result) ? result : [];
    output.push(...rows);
    if (rows.length < 100) break;
  }
  return output;
}

function actionUsesWorker(action, workerName) {
  if (action?.type !== 'worker') return false;
  const values = Array.isArray(action.value) ? action.value : [action.value].filter(Boolean);
  return values.length === 0 || values.some((value) => String(value).includes(workerName));
}

function ruleUsesWorker(rule, workerName) {
  return (rule?.actions || []).some((action) => actionUsesWorker(action, workerName));
}

async function getEmailRoutingDomains(env, zone) {
  const workerName = env.CF_WORKER_NAME || 'tempmail-worker';
  const zoneName = String(zone?.name || '').toLowerCase();
  const domains = new Set();

  const [settings, rules, catchAll, mxRecords] = await Promise.allSettled([
    cloudflareApi(env, `/zones/${zone.id}/email/routing`),
    cloudflareApiPages(env, `/zones/${zone.id}/email/routing/rules`),
    cloudflareApi(env, `/zones/${zone.id}/email/routing/rules/catch_all`),
    cloudflareApiPages(env, `/zones/${zone.id}/dns_records?type=MX`),
  ]);

  const routing = settings.status === 'fulfilled' ? settings.value : null;
  if (routing?.enabled && isValidApiDomain(zoneName)) domains.add(zoneName);

  const list = rules.status === 'fulfilled' ? rules.value : [];
  for (const rule of list) {
    if (rule?.enabled === false || !ruleUsesWorker(rule, workerName)) continue;
    for (const matcher of rule.matchers || []) {
      const target = String(matcher?.value || '').toLowerCase().replace(/^.*@/, '');
      if (isValidApiDomain(target)) domains.add(target);
    }
    if (isValidApiDomain(zoneName)) domains.add(zoneName);
  }

  const catchAllRule = catchAll.status === 'fulfilled' ? catchAll.value : null;
  if (catchAllRule?.enabled !== false && ruleUsesWorker(catchAllRule, workerName) && isValidApiDomain(zoneName)) {
    domains.add(zoneName);
  }

  const records = mxRecords.status === 'fulfilled' ? mxRecords.value : [];
  for (const record of records) {
    const name = String(record?.name || '').toLowerCase();
    const content = String(record?.content || '').toLowerCase();
    if (isValidApiDomain(name) && /mx\d*\.cloudflare\.net|route\d*\.mx\.cloudflare\.net|cloudflare/i.test(content)) {
      domains.add(name);
    }
  }

  return [...domains];
}

async function syncCloudflareDomains(env) {
  const zones = await cloudflareApiPages(env, '/zones?status=active');
  const synced = [];

  for (const zone of zones) {
    if (!zone?.id || !isValidApiDomain(String(zone?.name || ''))) continue;

    try {
      const domains = await getEmailRoutingDomains(env, zone);
      for (const domain of domains) {
        await addDomain(env, domain);
        synced.push(domain);
      }
    } catch (error) {
      console.error(`❌ Gagal sync Email Routing ${zone.name}:`, error);
    }
  }

  return [...new Set(synced)].sort();
}

function adminProfileFromSettings(settings = {}) {
  return {
    name: settings.admin_name || 'Admin',
    picture: settings.admin_picture || '',
  };
}

const apiHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type, x-api-key, authorization',
  'cache-control': 'no-store',
};

function jsonResponse(data, init = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    ...init,
    headers: { ...apiHeaders, ...(init.headers || {}) },
  });
}

function getRequestApiKey(request) {
  const headerKey = request.headers.get('x-api-key') || '';
  const auth = request.headers.get('authorization') || '';
  const bearerKey = auth.replace(/^Bearer\s+/i, '').trim();
  const urlKey = new URL(request.url).searchParams.get('key') || new URL(request.url).searchParams.get('api_key') || '';

  return [headerKey, bearerKey, urlKey].find(Boolean) || '';
}

async function generateApiKey(env) {
  const adminPassword = env.ADMIN_PASSWORD || '';
  if (!adminPassword) return '';

  const bytes = crypto.getRandomValues(new Uint8Array(18));
  const seed = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const signature = (await sha256(`${seed}:${adminPassword}`)).slice(0, 32);
  return `zcus_${seed}_${signature}`;
}

async function saveActiveGeneratedApiKey(env, key) {
  if (!key) return;
  await setAdminSetting(env, 'active_api_key_hash', await sha256(key));
}

async function isValidGeneratedApiKey(key, env) {
  const adminPassword = env.ADMIN_PASSWORD || '';
  const match = String(key).match(/^zcus_([a-f0-9]{36})_([a-f0-9]{32})$/);
  if (!adminPassword || !match) return false;

  const expected = (await sha256(`${match[1]}:${adminPassword}`)).slice(0, 32);
  if (expected !== match[2]) return false;

  const settings = await getAdminSettings(env);
  const activeHash = settings.active_api_key_hash || '';
  if (!activeHash) return false;

  return activeHash === await sha256(key);
}

async function isValidApiKey(request, env) {
  const key = getRequestApiKey(request);
  if (!key) return false;

  if (env.API_KEY && key === env.API_KEY) return true;
  return isValidGeneratedApiKey(key, env);
}

function parseApiTarget(pathname) {
  const raw = decodeURIComponent(pathname.replace(/^\/api\/messages\/?/i, '')).trim().toLowerCase();

  if (isValidApiEmail(raw)) {
    return { type: 'mailbox', value: raw };
  }

  const domain = raw.startsWith('@') ? raw.slice(1) : raw;
  if (isValidApiDomain(domain)) {
    return { type: 'domain', value: domain };
  }

  return null;
}

function mapApiEmail(email) {
  return {
    id: email.id,
    sender: email.sender || '',
    recipient: email.recipient || '',
    subject: email.subject || '(Tanpa Subjek)',
    body: email.body_text || '',
    body_html: email.body_html || '',
    created_at: formatDateTime(email.created_at || ''),
  };
}

function getApiDocsText(apiKey = '') {
  const key = apiKey || 'API_KEY_ANDA';
  return `ZCUSMAIL API DOCS - TEXT VERSION FOR AI

BASE URL
http://mail.zcus.biz.id/api

AUTHENTICATION
Gunakan salah satu metode berikut:
1. Header x-api-key
   x-api-key: ${key}

2. Header Authorization Bearer
   Authorization: Bearer ${key}

3. Query string
   ?api_key=${key}

ENDPOINTS
1. Cek API
   GET http://mail.zcus.biz.id/api

2. Ambil email spesifik
   GET http://mail.zcus.biz.id/api/messages/{email}
   Contoh:
   GET http://mail.zcus.biz.id/api/messages/user@gpt.zzzza.biz.id

3. Ambil semua email dari domain
   GET http://mail.zcus.biz.id/api/messages/@{domain}
   Contoh:
   GET http://mail.zcus.biz.id/api/messages/@zcus.biz.id

CONTOH URL LANGSUNG
http://mail.zcus.biz.id/api/messages/user@gpt.zzzza.biz.id?api_key=${key}

CONTOH CURL
curl -H "x-api-key: ${key}" "http://mail.zcus.biz.id/api/messages/user@gpt.zzzza.biz.id"

curl "http://mail.zcus.biz.id/api/messages/user@gpt.zzzza.biz.id?api_key=${key}"

CONTOH NODE.JS
const API_KEY = '${key}';
const target = 'user@gpt.zzzza.biz.id';
const url = 'http://mail.zcus.biz.id/api/messages/' + encodeURIComponent(target);
const res = await fetch(url, {
  headers: { 'x-api-key': API_KEY }
});
const messages = await res.json();
console.log(messages);

CONTOH PYTHON
import urllib.parse
import requests

API_KEY = '${key}'
target = 'user@gpt.zzzza.biz.id'
url = 'http://mail.zcus.biz.id/api/messages/' + urllib.parse.quote(target)
res = requests.get(url, headers={'x-api-key': API_KEY})
print(res.json())

CONTOH PHP
<?php
$apiKey = '${key}';
$target = 'user@gpt.zzzza.biz.id';
$ch = curl_init('http://mail.zcus.biz.id/api/messages/' . urlencode($target));
curl_setopt($ch, CURLOPT_HTTPHEADER, ['x-api-key: ' . $apiKey]);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
$response = curl_exec($ch);
curl_close($ch);
var_dump(json_decode($response, true));

RESPONSE FIELD
- id
- sender
- recipient
- subject
- body
- body_html
- created_at

CATATAN
- Kalau generate API key baru dari admin docs, generated API key lama otomatis tidak valid.
- Secret API_KEY dari Cloudflare tetap valid kalau masih diset di environment.
- Pastikan email target sama persis. Contoh gpt.zzza.biz.id berbeda dengan gpt.zzza.biz.id.id.`;
}

function renderAdminDocs(apiKey = '', profile = {}, mode = 'visual') {
  return renderDashboard([], {
    address: 'admin@zcus.biz.id',
    isAdmin: true,
    docsOnly: true,
    docsTextOnly: mode === 'text',
    apiKey: apiKey || 'BELUM DIGENERATE',
    adminName: profile.name,
    adminPicture: profile.picture,
  });
}

function renderAdminProfile(profile = {}, message = '', error = '') {
  return renderDashboard([], {
    address: 'admin@zcus.biz.id',
    isAdmin: true,
    profileOnly: true,
    adminName: profile.name,
    adminPicture: profile.picture,
    profileMessage: message,
    profileError: error,
  });
}

function renderAdminLogin(error = '') {
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ZCUSMAIL Admin Login</title>
  <style>
    :root { color-scheme: dark; --bg:#09090b; --card:#18181b; --input:#27272a; --text:#f8fafc; --muted:#a1a1aa; --border:#e4e4e7; --primary:#2563eb; --accent:#e11d48; --shadow:#1d4ed8; }
    * { box-sizing: border-box; }
    body { margin:0; min-height:100vh; display:grid; place-items:center; padding:18px; font-family:Inter, ui-sans-serif, system-ui, Arial, sans-serif; color:var(--text); background:radial-gradient(circle at 20% 0%, rgba(37,99,235,.18), transparent 24rem), radial-gradient(circle at 80% 4%, rgba(8,145,178,.16), transparent 26rem), var(--bg); }
    body::before { content:""; position:fixed; inset:0; pointer-events:none; background:linear-gradient(rgba(255,255,255,.025) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.025) 1px, transparent 1px); background-size:42px 42px; }
    form { position:relative; width:min(440px, calc(100vw - 32px)); padding:32px; border:3px solid var(--border); border-radius:0; background:var(--card); box-shadow:6px 6px 0 var(--shadow); text-align:center; }
    h1 { margin:0 0 10px; color:var(--primary); font-size:40px; line-height:44px; letter-spacing:-.06em; font-weight:1000; text-transform:uppercase; }
    p { margin:0 0 22px; color:var(--muted); line-height:1.6; font:800 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    input { width:100%; height:56px; border:3px solid var(--border); outline:0; border-radius:0; padding:14px 16px; color:var(--text); background:var(--input); font-size:16px; font-weight:800; }
    button { width:100%; min-height:46px; margin-top:14px; border:3px solid var(--border); border-radius:0; padding:12px 18px; color:white; font-weight:1000; cursor:pointer; background:var(--primary); box-shadow:4px 4px 0 var(--shadow); text-transform:uppercase; }
    .error { margin:0 0 14px; color:#fecdd3; background:#7f1d1d; border:3px solid var(--border); padding:12px; box-shadow:3px 3px 0 var(--shadow); }
    a { display:inline-flex; margin-top:16px; color:var(--text); text-decoration:none; font-weight:1000; text-transform:uppercase; }
  </style>
</head>
<body>
  <form method="post" action="/admin/login">
    <h1>Admin Login</h1>
    <p>Masuk untuk membaca semua email tanpa filter inbox.</p>
    ${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
    <input name="password" type="password" placeholder="Admin password" autocomplete="current-password" required>
    <button type="submit">MASUK ADMIN</button>
    <a href="/">Kembali ke inbox publik</a>
  </form>
</body>
</html>`;
}

function renderUserLogin(error = '', info = '') {
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ZCUSMAIL Login</title>
  <style>
    :root { color-scheme: dark; --bg:#09090b; --card:#18181b; --text:#f8fafc; --muted:#a1a1aa; --border:#e4e4e7; --primary:#2563eb; --shadow:#1d4ed8; }
    * { box-sizing: border-box; }
    body { margin:0; min-height:100vh; display:grid; place-items:center; padding:16px; font-family:Inter, system-ui, Arial; color:var(--text); background:radial-gradient(circle at 20% 0%, rgba(37,99,235,.18), transparent 24rem), var(--bg); }
    .card { width:min(480px, 100%); background:var(--card); border:3px solid var(--border); box-shadow:6px 6px 0 var(--shadow); padding:24px; display:grid; gap:12px; }
    h1 { margin:0; color:var(--primary); font-size:30px; font-weight:1000; }
    p { margin:0; color:var(--muted); font:800 12px ui-monospace, monospace; }
    .msg { padding:10px; border:2px solid var(--border); font-weight:800; }
    .err { background:#7f1d1d; color:#fecdd3; }
    .ok { background:#064e3b; color:#bbf7d0; }
    .oauth, input, button, .link { width:100%; min-height:44px; border:2px solid var(--border); text-decoration:none; font-weight:900; }
    .oauth { display:grid; place-items:center; }
    .google { background:#fff; color:#111; }
    .github { background:#24292f; color:#fff; }
    .discord { background:#5865f2; color:#fff; }
    input { background:#27272a; color:#fff; padding:10px 12px; }
    button { background:var(--primary); color:#fff; cursor:pointer; }
    .link { display:grid; place-items:center; color:#93c5fd; background:transparent; }
  </style>
</head>
<body>
  <form method="post" action="/login" class="card">
    <h1>LOGIN ZCUSMAIL</h1>
    <p>Admin dan user satu login. Hak akses admin dari role akun.</p>
    ${error ? `<div class="msg err">${escapeHtml(error)}</div>` : ''}
    ${info ? `<div class="msg ok">${escapeHtml(info)}</div>` : ''}
    <a href="/auth/oauth/google" class="oauth google">Login Google</a>
    <a href="/auth/oauth/github" class="oauth github">Login GitHub</a>
    <a href="/auth/oauth/discord" class="oauth discord">Login Discord</a>
    <input name="login" placeholder="Email atau username" required>
    <input name="password" type="password" placeholder="Password" required>
    <button type="submit">Masuk username/password</button>
    <a href="/register" class="link">Buat akun</a>
  </form>
</body>
</html>`;
}

function renderUserRegister(error = '') {
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Register</title></head>
<body style="font-family:Inter,system-ui,Arial;background:#09090b;color:#f8fafc;display:grid;place-items:center;min-height:100vh;padding:16px;">
<form method="post" action="/register" style="background:#18181b;border:3px solid #e4e4e7;padding:24px;max-width:480px;width:100%;display:grid;gap:10px;box-shadow:6px 6px 0 #1d4ed8;">
<h2 style="margin:0;color:#2563eb;">BUAT AKUN</h2>
${error ? `<div style="color:#fecdd3;background:#7f1d1d;padding:8px;border:2px solid #e4e4e7;">${escapeHtml(error)}</div>` : ''}
<input name="email" type="email" placeholder="Email" required style="height:44px;padding:10px;background:#27272a;color:#fff;border:2px solid #e4e4e7;">
<input name="username" placeholder="Username" required style="height:44px;padding:10px;background:#27272a;color:#fff;border:2px solid #e4e4e7;">
<input name="password" type="password" placeholder="Password" required style="height:44px;padding:10px;background:#27272a;color:#fff;border:2px solid #e4e4e7;">
<button type="submit" style="height:44px;background:#2563eb;color:#fff;border:2px solid #e4e4e7;font-weight:900;">Daftar</button>
<a href="/login" style="color:#93c5fd;text-decoration:none;font-weight:900;">Sudah punya akun</a>
</form></body></html>`;
}

function renderAdminUsers(users = [], logs = [], domains = [], mailActivities = []) {
  const activeUsers = users.filter((user) => user.status === 'active').length;
  const activeDomains = domains.filter((item) => (item.status || 'active') === 'active').length;
  const rows = users.map((user) => `<tr><td><span class="mono">#${escapeHtml(user.id)}</span></td><td><strong>${escapeHtml(user.email)}</strong></td><td>${escapeHtml(user.username)}</td><td><span class="chip chip-blue">${escapeHtml(user.provider)}</span></td><td><span class="chip">${escapeHtml(user.role)}</span></td><td><span class="chip ${user.status === 'active' ? 'chip-green' : 'chip-red'}">${escapeHtml(user.status)}</span></td><td>${escapeHtml(formatDateTime(user.created_at || ''))}</td><td><form method="post" action="/admin/users/status"><input type="hidden" name="id" value="${escapeHtml(user.id)}"><input type="hidden" name="status" value="${user.status === 'active' ? 'disabled' : 'active'}"><button class="${user.status === 'active' ? 'danger' : 'success'}">${user.status === 'active' ? 'DISABLE' : 'ENABLE'}</button></form></td></tr>`).join('');
  const logRows = logs.map((log) => `<tr><td>${escapeHtml(formatDateTime(log.created_at || ''))}</td><td><strong>${escapeHtml(log.actor_email || '-')}</strong></td><td class="mono">${escapeHtml(log.ip || '-')}</td><td><span class="chip chip-blue">${escapeHtml(log.action || '')}</span></td><td>${escapeHtml(log.target || '')}</td><td>${escapeHtml(log.detail || '')}</td></tr>`).join('');
  const mailRows = mailActivities.map((mail) => `<tr><td>${escapeHtml(formatDateTime(mail.created_at || ''))}</td><td><span class="chip chip-blue">${escapeHtml(mail.source || '-')}</span></td><td><strong>${escapeHtml(mail.mailbox || '-')}</strong></td><td>${escapeHtml(mail.sender || '-')}</td><td>${escapeHtml(mail.subject || '(Tanpa Subjek)')}</td></tr>`).join('');
  const domainRows = domains.map((item) => `<tr><td><strong>@${escapeHtml(item.domain)}</strong></td><td><span class="chip ${item.status === 'active' ? 'chip-green' : 'chip-red'}">${escapeHtml(item.status || 'active')}</span></td><td>${escapeHtml(formatDateTime(item.created_at || ''))}</td><td class="actions"><form method="post" action="/admin/domains/status"><input type="hidden" name="domain" value="${escapeHtml(item.domain)}"><input type="hidden" name="status" value="${item.status === 'active' ? 'disabled' : 'active'}"><button class="${item.status === 'active' ? 'warning' : 'success'}">${item.status === 'active' ? 'DISABLE' : 'ENABLE'}</button></form><details><summary>EDIT</summary><form method="post" action="/admin/domains/edit" class="inline-edit"><input type="hidden" name="old_domain" value="${escapeHtml(item.domain)}"><input name="new_domain" placeholder="domain-baru.com" required><button>SAVE</button></form></details><form method="post" action="/admin/domains/delete"><input type="hidden" name="domain" value="${escapeHtml(item.domain)}"><button class="danger">DELETE</button></form></td></tr>`).join('');
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ZCUSMAIL Manage</title><style>:root{color-scheme:dark;--bg:#09090b;--card:#18181b;--input:#27272a;--text:#f8fafc;--muted:#a1a1aa;--border:#3f3f46;--line:#27272a;--primary:#2563eb;--cyan:#0891b2;--green:#16a34a;--red:#dc2626;--yellow:#ca8a04;--shadow:#1d4ed8}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 12% 0%,rgba(37,99,235,.2),transparent 28rem),radial-gradient(circle at 90% 0%,rgba(8,145,178,.14),transparent 28rem),var(--bg);color:var(--text);font-family:Inter,system-ui,Arial}nav{position:sticky;top:0;z-index:10;border-bottom:3px solid #e4e4e7;background:rgba(24,24,27,.94);backdrop-filter:blur(14px)}.nav-inner{height:72px;padding:0 18px;display:flex;align-items:center;justify-content:space-between;gap:16px}.brand{display:flex;align-items:center;gap:10px;font-size:18px;font-weight:1000}.bolt{width:40px;height:40px;display:grid;place-items:center;background:var(--primary);border:3px solid #e4e4e7;box-shadow:4px 4px 0 var(--shadow)}.nav-links{display:flex;gap:10px;align-items:center;flex-wrap:wrap}a,button{background:var(--primary);color:#fff;border:2px solid #e4e4e7;padding:8px 12px;font-weight:1000;text-decoration:none;cursor:pointer;box-shadow:3px 3px 0 var(--shadow)}a:hover,button:hover{transform:translate(-1px,-1px)}.ghost{background:#18181b}.danger{background:var(--red)}.success{background:var(--green)}.warning{background:var(--yellow)}main{max-width:1180px;margin:0 auto;padding:28px 16px}.hero{display:flex;justify-content:space-between;gap:18px;align-items:end;margin-bottom:18px}.hero h1{margin:0;color:#60a5fa;font-size:38px;letter-spacing:-.05em}.hero p{margin:6px 0 0;color:var(--muted);font:800 13px ui-monospace,monospace}.stats{display:grid;grid-template-columns:repeat(3,minmax(130px,1fr));gap:12px;margin:18px 0}.stat,.card{border:3px solid #e4e4e7;background:var(--card);box-shadow:6px 6px 0 var(--shadow)}.stat{padding:16px}.stat small{display:block;color:var(--muted);font-weight:900;text-transform:uppercase}.stat strong{display:block;margin-top:6px;font-size:28px}.card{margin:18px 0;overflow:hidden}.card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px;border-bottom:2px solid var(--border)}.card-head h2{margin:0;font-size:20px}.add-form{display:flex;gap:10px;flex-wrap:wrap}.add-form input,.inline-edit input{height:40px;min-width:240px;padding:8px 10px;background:var(--input);color:#fff;border:2px solid #e4e4e7;font-weight:800}.table-wrap{overflow:auto}table{width:100%;border-collapse:separate;border-spacing:0;background:#111113}th,td{padding:12px 14px;border-bottom:1px solid var(--line);text-align:left;font-size:13px;vertical-align:middle}th{position:sticky;top:0;background:#18181b;color:#93c5fd;text-transform:uppercase;font-size:11px;letter-spacing:.08em}tr:hover td{background:#1f1f24}.chip{display:inline-flex;align-items:center;border:1px solid #52525b;background:#27272a;color:#e4e4e7;padding:4px 8px;font-size:11px;font-weight:1000;text-transform:uppercase}.chip-green{background:#052e16;color:#86efac;border-color:#16a34a}.chip-red{background:#450a0a;color:#fecaca;border-color:#dc2626}.chip-blue{background:#172554;color:#bfdbfe;border-color:#2563eb}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.actions form{display:inline-flex;margin:0}.actions button{padding:7px 10px;font-size:11px}.inline-edit{margin-top:8px;display:flex!important;gap:8px}details summary{cursor:pointer;color:#93c5fd;font-weight:1000}@media(max-width:760px){.nav-inner,.hero{align-items:flex-start;flex-direction:column;height:auto;padding:14px}.stats{grid-template-columns:1fr}.card-head{align-items:flex-start;flex-direction:column}.add-form input{width:100%;min-width:0}}</style></head><body><nav><div class="nav-inner"><div class="brand"><span class="bolt">⚡</span><span>ZCUSMAIL</span></div><div class="nav-links"><a class="ghost" href="/admin">INBOX</a><a href="/admin/manage">MANAGE</a><a class="ghost" href="/admin/docs">DOCS</a><a class="danger" href="/admin/logout">LOGOUT</a></div></div></nav><main><section class="hero"><div><h1>MANAGE CENTER</h1><p>Kelola domain, user, dan audit activity dari satu panel.</p></div></section><section class="stats"><div class="stat"><small>Total User</small><strong>${users.length}</strong></div><div class="stat"><small>Active User</small><strong>${activeUsers}</strong></div><div class="stat"><small>Active Domain</small><strong>${activeDomains}</strong></div></section><section class="card"><div class="card-head"><h2>Manage Domain</h2><form method="post" action="/admin/domains/add" class="add-form"><input name="domain" placeholder="contoh.com" required><button>ADD DOMAIN</button></form></div><div class="table-wrap"><table><thead><tr><th>Domain</th><th>Status</th><th>Created</th><th>Action</th></tr></thead><tbody>${domainRows || '<tr><td colspan="4">Belum ada domain managed.</td></tr>'}</tbody></table></div></section><section class="card"><div class="card-head"><h2>Manage User</h2></div><div class="table-wrap"><table><thead><tr><th>ID</th><th>Email</th><th>Username</th><th>Provider</th><th>Role</th><th>Status</th><th>Created</th><th>Action</th></tr></thead><tbody>${rows || '<tr><td colspan="8">Belum ada user.</td></tr>'}</tbody></table></div></section><section class="card"><div class="card-head"><h2>Mail Activity</h2></div><div class="table-wrap"><table><thead><tr><th>Time</th><th>Source</th><th>User Mailbox</th><th>Sender</th><th>Subject</th></tr></thead><tbody>${mailRows || '<tr><td colspan="5">Belum ada activity mail.</td></tr>'}</tbody></table></div></section><section class="card"><div class="card-head"><h2>System Activity</h2></div><div class="table-wrap"><table><thead><tr><th>Time</th><th>User Email</th><th>IP</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>${logRows || '<tr><td colspan="6">Belum ada log.</td></tr>'}</tbody></table></div></section></main></body></html>`;
}

function letterFor(value = '') {
  const cleaned = String(value || '').replace(/[^a-zA-Z0-9]/g, '');
  return (cleaned[0] || '✉').toUpperCase();
}

function colorFor(value = '') {
  const palette = ['#2563eb', '#0891b2', '#7c3aed', '#db2777', '#ea580c', '#16a34a', '#dc2626', '#0ea5e9'];
  const cleaned = String(value || '').toLowerCase();
  let hash = 0;
  for (let i = 0; i < cleaned.length; i += 1) hash = (hash * 31 + cleaned.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}

function renderMailRows(emails) {
  return emails.map((email, index) => {
    const body = cleanEmailBody(email.body_text || '');
    const html = sanitizeEmailHtml(email.body_html || '');
    const preview = previewText(body || htmlToReadableText(html)) || 'Tidak ada isi email.';
    const content = html
      ? `<iframe class="mail-frame" sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="${escapeHtml(html)}"></iframe>`
      : `<pre>${escapeHtml(body)}</pre>`;
    const date = formatDateTime(email.created_at || '');
    const avatarLetter = escapeHtml(letterFor(email.sender || email.subject || '?'));
    const avatarColor = escapeHtml(colorFor(email.sender || email.recipient || 'x'));

    return `
    <article class="mail-card ${index === 0 ? 'active' : ''}" style="--avatar-bg:${avatarColor}">
      <button type="button" class="mail-head" onclick="openMail(this)">
        <span class="mail-avatar" aria-hidden="true">${avatarLetter}</span>
        <span class="mail-main">
          <strong>${escapeHtml(email.subject || '(Tanpa Subjek)')}</strong>
          <small>${escapeHtml(email.sender)} → ${escapeHtml(email.recipient)}</small>
          <em>${escapeHtml(preview)}</em>
        </span>
        <span class="mail-meta"><span>${escapeHtml(date)}</span><b>${html ? 'HTML' : 'TEXT'}</b></span>
      </button>
      <template class="mail-content" data-subject="${escapeHtml(email.subject || '(Tanpa Subjek)')}" data-sender="${escapeHtml(email.sender)}" data-recipient="${escapeHtml(email.recipient)}" data-date="${escapeHtml(date)}">${content}</template>
    </article>
  `;
  }).join('');
}

function renderInbox(emails, options = {}) {
  const activeAddress = options.address || emails[0]?.recipient || 'admin@zcus.biz.id';
  const isAdmin = options.isAdmin || false;
  const rows = renderMailRows(emails);
  const first = emails[0] || null;
  const firstBody = first ? cleanEmailBody(first.body_text || '') : '';
  const firstHtml = first ? sanitizeEmailHtml(first.body_html || '') : '';
  const selectedDomain = options.selectedDomain || '';
  const firstContent = firstHtml
    ? `<iframe class="mail-frame" sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="${escapeHtml(firstHtml)}"></iframe>`
    : first
      ? `<pre>${escapeHtml(firstBody)}</pre>`
      : '<div class="reader-empty"><div>✉</div><h2>PILIH PESAN DI SAMPING</h2><p>...</p><small>-</small></div>';

  const emptyState = `<div class="empty"><div class="empty-illu" aria-hidden="true"><span>✉</span></div><h3>Belum ada pesan</h3><p>Email yang masuk ke <strong>${escapeHtml(activeAddress)}</strong> akan muncul di sini otomatis.</p><small>Auto refresh aktif.</small></div>`;
  return `<div class="panel inbox" id="inbox">
    <div class="inbox-top">
      <button type="button" class="back-inbox" onclick="toggleInboxView(false)">← KEMBALI</button>
      <div class="inbox-title"><span class="tray">▤</span><div><strong>${isAdmin ? 'ADMIN INBOX' : 'INBOX'}</strong><div class="addr">${escapeHtml(isAdmin ? (selectedDomain ? `@${selectedDomain}` : 'Semua domain') : activeAddress)}</div></div></div>
      <div class="inbox-actions"><button type="button" onclick="toggleInboxView(true)">⛶ BUKA INBOX</button><button type="button" class="inbox-refresh" onclick="refreshInbox(event, true)">↻ FORCE</button><div class="count">${emails.length} PESAN</div></div>
    </div>
    <div class="inbox-grid">
      <div class="mail-list">
        ${rows || emptyState}
      </div>
      <div class="mail-reader" id="mail-reader">
        <div class="reader-head">
          <h2>${escapeHtml(first?.subject || 'PILIH PESAN DI SAMPING')}</h2>
          <p>${escapeHtml(first ? `${first.sender} → ${first.recipient}` : '...')}</p>
          <small>${escapeHtml(first ? formatDateTime(first.created_at || '') : '-')}</small>
        </div>
        <div class="reader-body">${firstContent}</div>
      </div>
    </div>
  </div>`;
}

function renderDashboard(emails, options = {}) {
  const activeAddress = options.address || emails[0]?.recipient || 'admin@zcus.biz.id';
  const isAdmin = options.isAdmin || false;
  const docsOnly = options.docsOnly || false;
  const docsTextOnly = options.docsTextOnly || false;
  const profileOnly = options.profileOnly || false;
  const apiKey = options.apiKey || 'BELUM DISET';
  const adminName = options.adminName || 'Admin';
  const adminPicture = options.adminPicture || '';
  const profileMessage = options.profileMessage || '';
  const profileError = options.profileError || '';
  const domains = options.domains || [];
  const selectedDomain = options.selectedDomain || '';
  const domainOptions = ['<option value="">SEMUA DOMAIN</option>', ...domains.map((domain) => `<option value="${escapeHtml(domain)}" ${domain === selectedDomain ? 'selected' : ''}>@${escapeHtml(domain)}</option>`)].join('');
  const blockedDomainNotice = options.blockedDomainNotice || '';

  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ZCUSMAIL | Premium Temp Mail</title>
  <style>
    :root { color-scheme: dark; --bg:#09090b; --card:#18181b; --input:#27272a; --text:#f8fafc; --muted:#a1a1aa; --border:#e4e4e7; --primary:#2563eb; --secondary:#0891b2; --accent:#e11d48; --shadow:#1d4ed8; --green:#22c55e; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; font-family: Inter, ui-sans-serif, system-ui, Arial, sans-serif; color: var(--text); background: radial-gradient(circle at 20% 0%, rgba(37,99,235,.18), transparent 24rem), radial-gradient(circle at 80% 4%, rgba(8,145,178,.16), transparent 26rem), var(--bg); }
    body.light { --bg:#f8fafc; --card:#ffffff; --input:#e2e8f0; --text:#0f172a; --muted:#475569; --border:#0f172a; --primary:#2563eb; --secondary:#0891b2; --accent:#e11d48; --shadow:#60a5fa; --green:#16a34a; color-scheme: light; }
    body::before { content:""; position:fixed; inset:0; pointer-events:none; background:linear-gradient(rgba(255,255,255,.025) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.025) 1px, transparent 1px); background-size:42px 42px; }
    body.light::before { background:linear-gradient(rgba(15,23,42,.06) 1px, transparent 1px), linear-gradient(90deg, rgba(15,23,42,.06) 1px, transparent 1px); background-size:42px 42px; }
    nav { position: sticky; top: 0; z-index: 2; background: var(--card); border-bottom: 4px solid var(--border); }
    main, footer { max-width: 768px; margin: 0 auto; padding-left:16px; padding-right:16px; }
    .nav-inner { width:100%; height:72px; display:flex; align-items:center; justify-content:space-between; padding-left:16px; padding-right:16px; }
    .brand { display:flex; align-items:center; gap:10px; font-size:18px; font-weight:1000; letter-spacing:-.04em; }
    .bolt { width:40px; height:40px; display:grid; place-items:center; border-radius:0; background: var(--primary); border:3px solid var(--border); box-shadow: 4px 4px 0 var(--shadow); }
    .nav-actions { display:flex; gap:12px; align-items:center; margin-left:auto; padding-right:0; }
    .profile-menu { position:relative; right:auto; top:auto; z-index:40; margin-left:0; }
    .profile-chip { min-height:44px; padding:6px 10px; color:var(--text); background:var(--card); }
    .avatar { width:28px; height:28px; display:grid; place-items:center; border:2px solid var(--border); background:var(--primary); color:#fff; overflow:hidden; font-size:12px; }
    .avatar img { width:100%; height:100%; object-fit:cover; display:block; }
    .profile-dropdown { position:absolute; right:0; top:calc(100% + 12px); z-index:41; min-width:190px; display:none; padding:10px; border:3px solid var(--border); background:var(--card); box-shadow:6px 6px 0 var(--shadow); }
    .profile-dropdown.open { display:grid; gap:10px; }
    .profile-dropdown .btn { width:100%; justify-content:flex-start; }
    button, .btn { border:3px solid var(--border); border-radius:0; padding:10px 18px; min-height:40px; color:white; font-size:14px; font-weight:1000; cursor:pointer; text-decoration:none; background: var(--primary); box-shadow: 4px 4px 0 var(--shadow); display:inline-flex; align-items:center; justify-content:center; gap:8px; text-transform:uppercase; }
    button:hover, .btn:hover { box-shadow:5px 5px 0 var(--shadow); transform:translate(-1px,-1px); }
    .ghost { background: var(--card); border:3px solid var(--border); box-shadow:4px 4px 0 var(--shadow); }
    main { padding-top: 40px; padding-bottom: 34px; }
    .hero { display:flex; flex-direction:column; gap:32px; align-items:stretch; }
    .panel { position:relative; border:3px solid var(--border); border-radius:0; background: var(--card); box-shadow: 6px 6px 0 var(--shadow); }
    .left { padding:32px; text-align:center; margin-bottom:0; }
    h1 { margin:0; font-size:40px; line-height:44px; letter-spacing:-.06em; font-weight:1000; text-align:center; color:var(--primary); }
    .sub { margin:8px auto 26px; color:var(--muted); font-size:14px; line-height:1.6; max-width:660px; text-align:center; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .address-box { display:flex; gap:12px; padding:0; margin-bottom:24px; border-radius:0; border:0; background:transparent; box-shadow:none; }
    input, select { width:100%; height:58px; border:3px solid var(--border); outline:0; border-radius:0; padding:14px 16px; color:var(--text); background:var(--input); font-size:18px; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight:800; user-select:none; caret-color:transparent; cursor:default; }
    select { cursor:pointer; caret-color:auto; user-select:auto; text-transform:uppercase; }
    input::selection { background:transparent; color:var(--text); }
    .address-box button { width:132px; height:58px; flex:0 0 132px; padding:14px 24px; font-size:16px; background:var(--secondary); }
    .domain-filter { max-width:280px; margin:0 0 16px; padding:10px; border:3px solid var(--border); background:var(--input); box-shadow:3px 3px 0 var(--shadow); }
    .domain-filter form { display:block; margin:0; }
    .domain-filter label { color:var(--muted); font:900 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-transform:uppercase; text-align:left; }
    .domain-filter select { height:42px; margin-top:6px; padding:8px 10px; font-size:13px; background:var(--card); }
    .tools { display:flex; flex-wrap:wrap; align-items:center; gap:12px; margin-top:0; margin-bottom:22px; padding-bottom:22px; border-bottom:2px dashed var(--border); }
    .tools button:first-child { width:auto; min-width:196px; height:44px; background:var(--accent); }
    .tools .domain-shortcut { width:52px; height:44px; padding:10px 16px; }
    .tools button.ghost { width:52px; height:44px; padding:10px 16px; }
    .auto-refresh { margin-left:auto; color:var(--muted); font:800 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-transform:uppercase; }
    .auto-refresh b { color:var(--text); background:rgba(255,255,255,.06); padding:4px 8px; }
    .status { display:flex; align-items:center; gap:12px; margin:0; color:var(--muted); font:800 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .status-badge { display:inline-flex; align-items:center; justify-content:center; gap:8px; padding:7px 12px; border:2px solid var(--border); background:#064e3b; color:#34d399; box-shadow:2px 2px 0 var(--shadow); font-weight:1000; }
    .admin-status .status-badge { background:#0f172a; color:#93c5fd; }
    .dot { width:9px; height:9px; border-radius:999px; background:var(--green); box-shadow:0 0 18px var(--green); }
    .api-docs { padding:24px; text-align:left; }
    .api-docs h2 { margin:0 0 12px; color:var(--primary); font-size:24px; font-weight:1000; text-transform:uppercase; }
    .api-docs p { margin:0 0 14px; color:var(--muted); font-size:13px; line-height:1.6; }
    .api-docs code, .api-docs pre { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .api-docs code { color:#bfdbfe; }
    .api-docs pre { margin:10px 0 16px; padding:14px; border:2px solid var(--border); background:#0f172a; color:#dbeafe; overflow:auto; font-size:12px; line-height:1.5; box-shadow:3px 3px 0 var(--shadow); }
    .api-doc-grid { display:grid; gap:14px; }
    .profile-form { padding:24px; }
    .profile-form label { display:block; margin:0 0 16px; color:var(--muted); font-size:12px; font-weight:1000; text-transform:uppercase; text-align:left; }
    .profile-form input { margin-top:8px; user-select:auto; caret-color:auto; cursor:text; }
    .profile-form input::selection { background:var(--primary); color:#fff; }
    .profile-preview { display:flex; align-items:center; gap:14px; margin-bottom:18px; padding:14px; border:3px solid var(--border); background:var(--input); box-shadow:3px 3px 0 var(--shadow); }
    .profile-preview .avatar { width:58px; height:58px; font-size:20px; }
    .notice { margin:0 0 16px; padding:12px; border:3px solid var(--border); box-shadow:3px 3px 0 var(--shadow); font-weight:900; }
    .notice.ok { background:#064e3b; color:#bbf7d0; }
    .notice.err { background:#7f1d1d; color:#fecdd3; }
    .logout { background:var(--accent); }
    .inbox { overflow:hidden; box-shadow:4px 4px 0 var(--shadow); }
    .inbox-top { display:flex; align-items:center; justify-content:space-between; gap:15px; padding:14px 16px; min-height:68px; border-bottom:3px solid var(--border); background:var(--card); }
    .back-inbox { display:none; height:42px; padding:8px 16px; font-size:12px; background:var(--accent); }
    .inbox-title { display:flex; align-items:center; gap:11px; min-width:0; font-weight:1000; }
    .tray { width:40px; height:40px; display:grid; place-items:center; border-radius:0; background:transparent; color:var(--primary); font-size:18px; }
    .addr { color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:14px; }
    .inbox-actions { display:flex; align-items:center; gap:11px; }
    .inbox-actions button { height:42px; padding:8px 16px; font-size:12px; }
    .inbox-actions button:first-child { background:var(--primary); }
    .inbox-refresh { display:none; }
    .count { white-space:nowrap; color:var(--bg); background:var(--border); padding:7px 12px; font-size:12px; font-weight:1000; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .inbox-grid { display:block; min-height:300px; }
    .mail-list { padding:24px; min-height:300px; border-right:0; }
    .mail-reader { min-width:0; background:#111827; display:none; flex-direction:column; }
    body.inbox-mode .mail-reader { display:flex; }
    .reader-head { padding:18px; border-bottom:3px solid var(--border); background:var(--card); }
    .reader-head h2 { margin:0 0 8px; font-size:20px; line-height:26px; font-weight:1000; }
    .reader-head p { margin:0 0 6px; color:var(--muted); font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .reader-head small { color:var(--muted); font-size:12px; }
    .reader-body { flex:1; min-height:300px; overflow:auto; }
    .reader-empty { min-height:330px; display:grid; place-content:center; gap:10px; text-align:center; color:var(--muted); }
    .reader-empty div { font-size:54px; }
    .reader-empty h2 { margin:0; color:var(--text); font-size:24px; }
    .confirm-backdrop { position:fixed; inset:0; z-index:99; display:none; place-items:center; padding:18px; background:rgba(0,0,0,.55); }
    .confirm-backdrop.show { display:grid; }
    .confirm-box { width:min(430px, 100%); padding:26px; border:3px solid #0f172a; background:#fff; color:#0f172a; text-align:center; box-shadow:8px 8px 0 #1d4ed8; }
    .confirm-icon { width:76px; height:76px; margin:0 auto 14px; display:grid; place-items:center; border:5px solid #f59e0b; border-radius:999px; color:#f59e0b; font-size:46px; font-weight:900; }
    .confirm-box h2 { margin:0 0 10px; color:#0f172a; font-size:26px; font-weight:1000; text-transform:uppercase; }
    .confirm-box p { margin:0 0 20px; color:#334155; }
    .confirm-actions { display:flex; justify-content:center; gap:12px; }
    .confirm-actions button { box-shadow:4px 4px 0 #1d4ed8; }
    .confirm-actions .cancel { background:#fff; color:#0f172a; border-color:#0f172a; }
    body.inbox-mode nav, body.inbox-mode .left, body.inbox-mode footer { display:none; }
    body.inbox-mode main { max-width:100%; width:100%; min-height:100vh; padding:0; }
    body.inbox-mode .hero { gap:0; min-height:100vh; }
    body.inbox-mode .inbox { width:100%; min-height:100vh; border:0; box-shadow:none; }
    body.inbox-mode .inbox-top { position:sticky; top:0; z-index:4; background:var(--card); }
    body.inbox-mode .back-inbox { display:inline-flex; }
    body.inbox-mode .inbox-actions button:first-child { display:none; }
    body.inbox-mode .inbox-refresh { display:inline-flex; }
    body.inbox-mode .inbox-grid { display:grid; grid-template-columns:330px minmax(0,1fr); min-height:calc(100vh - 68px); }
    body.inbox-mode .mail-list { height:calc(100vh - 68px); overflow:auto; border-right:3px solid var(--border); padding:16px; }
    body.inbox-mode .mail-reader { display:flex; height:calc(100vh - 68px); }
    .mail-card { margin-bottom:12px; border:3px solid var(--border); border-radius:0; background:var(--input); overflow:hidden; box-shadow:4px 4px 0 var(--shadow); transition: transform .12s ease, box-shadow .12s ease, background .12s ease; }
    .mail-card:hover { transform: translate(-1px,-1px); }
    .mail-card:hover, .mail-card.active { background:#2a2a32; box-shadow:5px 5px 0 var(--shadow); }
    .mail-head { width:100%; display:flex; align-items:flex-start; gap:12px; text-align:left; background:transparent; box-shadow:none; border:0; padding:14px; color:var(--text); }
    .mail-avatar { width:40px; height:40px; flex:0 0 auto; display:grid; place-items:center; border:2px solid var(--border); background:var(--avatar-bg, var(--primary)); color:#fff; font:1000 16px Inter, system-ui, sans-serif; letter-spacing:.02em; box-shadow:2px 2px 0 var(--shadow); }
    .mail-icon { width:30px; height:30px; flex:0 0 auto; display:grid; place-items:center; border-radius:0; background:transparent; color:var(--primary); box-shadow:none; }
    .mail-main { min-width:0; flex:1; }
    .mail-main strong, .mail-main small, .mail-main em { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .mail-main strong { font-size:14px; line-height:20px; font-weight:1000; }
    .mail-main small { color:var(--muted); margin-top:4px; font-size:12px; }
    .mail-main em { margin-top:7px; color:#d4d4d8; font-size:12px; font-style:normal; opacity:.9; }
    .mail-meta { flex:0 0 86px; display:flex; flex-direction:column; align-items:flex-end; gap:8px; color:var(--muted); font-size:10px; }
    .mail-meta b { color:var(--primary); font-size:11px; letter-spacing:.08em; }
    .mail-body { display:none; border-top:3px solid var(--border); background:#0f172a; }
    .mail-card.open .mail-body { display:none; }
    .mail-card pre, .reader-body pre { margin:0; padding:18px; white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; color:#dbeafe; max-height:none; overflow:auto; font:13px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .mail-frame { display:block; width:100%; height:620px; border:0; background:#fff; color-scheme:normal; }
    .empty { margin:0; padding:40px 16px; min-height:280px; display:grid; place-content:center; text-align:center; gap:10px; color:var(--muted); background:transparent; }
    .empty-illu { width:88px; height:88px; margin:0 auto; display:grid; place-items:center; border:3px solid var(--border); background:var(--input); box-shadow:4px 4px 0 var(--shadow); color:var(--primary); font-size:42px; animation: floatY 2.4s ease-in-out infinite; }
    .empty h3 { margin:0; color:var(--text); font-size:18px; }
    .empty p { margin:0; max-width:300px; }
    .empty small { color:var(--muted); font:800 11px ui-monospace, monospace; text-transform:uppercase; letter-spacing:.08em; }
    @keyframes floatY { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-6px); } }
    @keyframes fadeIn { from { opacity:0; transform: translateY(4px); } to { opacity:1; transform: none; } }
    #inbox { animation: fadeIn .25s ease; }
    footer { padding: 0 0 24px; color:var(--muted); text-align:center; font-size:14px; }
    @media (max-width: 760px) { .nav-inner, main, footer { width:100%; } .brand { font-size:14px; } .nav-actions { gap:8px; padding-right:0; } .profile-chip span:not(.avatar) { display:none; } .nav-actions .btn { padding:10px 14px; font-size:12px; } .nav-actions .ghost { width:40px; padding:10px 0; } .left { padding:20px; } .address-box { flex-direction:column; } .address-box button { width:100%; flex:auto; } .domain-filter { max-width:none; } h1 { font-size:32px; line-height:36px; } .tools { align-items:stretch; } .tools button:first-child { width:100%; } .auto-refresh { margin-left:0; width:100%; text-align:center; } .status { flex-direction:column; align-items:center; text-align:center; } .inbox-top, .inbox-actions { align-items:flex-start; flex-direction:column; } body.inbox-mode .inbox-grid { grid-template-columns:1fr; } body.inbox-mode .mail-list { border-right:0; border-bottom:3px solid var(--border); } body.inbox-mode .mail-reader { display:none; } body.reader-mode .mail-list { display:none; } body.reader-mode .mail-reader { display:flex; } }
  </style>
</head>
<body>
  <nav>
    <div class="nav-inner">
      <div class="brand"><span class="bolt">⚡</span><span>ZCUSMAIL</span></div>
      <div class="nav-actions"><button type="button" class="ghost" onclick="toggleTheme()" id="theme-toggle">☀</button>${isAdmin ? `<a class="btn ghost" href="${docsOnly || profileOnly ? '/admin' : '/admin/docs'}">${docsOnly || profileOnly ? 'ADMIN' : 'DOCS'}</a><a class="btn ghost" href="/admin/manage">MANAGE</a><a class="btn" href="/">▣ PUBLIC</a><div class="profile-menu"><button type="button" class="profile-chip" onclick="toggleProfileMenu(event)"><span class="avatar">${adminPicture ? `<img src="${escapeHtml(adminPicture)}" alt="">` : escapeHtml(adminName.slice(0, 1).toUpperCase())}</span><span>${escapeHtml(adminName)}</span>▾</button><div class="profile-dropdown" id="profile-dropdown"><a class="btn ghost" href="/admin/profile">SETTING</a><a class="btn logout" href="/admin/logout">LOGOUT</a></div></div>` : `<a class="btn" href="/admin">▣ ADMIN</a>`}</div>
    </div>
  </nav>
  <main>
    <section class="hero">
      <div class="panel left">
        <h1>${profileOnly ? 'ADMIN PROFILE' : isAdmin ? 'ADMIN PANEL' : 'TEMP MAIL PREMIUM'}</h1>
        <p class="sub">${profileOnly ? 'Ubah nama, picture, dan password admin.' : docsOnly ? 'Dokumentasi API private untuk membaca inbox via script.' : isAdmin ? 'Mode admin membaca semua email tanpa filter.' : 'Gunakan untuk daftar akun, verifikasi, atau bypass OTP. Tanpa daftar, tanpa data pribadi.'}</p>
        ${docsOnly || profileOnly ? '' : `<form class="address-box" onsubmit="event.preventDefault(); const v=document.getElementById('addr').value.trim().toLowerCase(); if(v){ location.href='/zcus.biz.id/'+encodeURIComponent(v); }">
          <input id="addr" name="email" value="${escapeHtml(activeAddress)}" placeholder="nama@zcus.biz.id" readonly onmousedown="event.preventDefault()" onselectstart="return false">
          <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('addr').value); this.textContent='✓ SALIN'">▣ SALIN</button>
        </form>
        ${isAdmin ? `<div class="domain-filter"><form method="get" action="/admin"><label>Filter Domain<select name="domain" onchange="this.form.submit()">${domainOptions}</select></label></form></div>` : ''}
        <div class="tools">
          <button type="button" onclick="${isAdmin ? 'refreshInbox(event)' : 'confirmNewEmail()'}">↝ ${isAdmin ? 'REFRESH ADMIN' : 'BUAT EMAIL BARU'}</button>
          <button type="button" class="ghost" onclick="refreshInbox(event)">↻</button>
          ${isAdmin ? `<form method="post" action="/admin/sync-domains"><button type="submit">SYNC DOMAIN</button></form>` : ''}
          <span class="auto-refresh">Auto refresh: <b id="refresh-countdown">30s</b></span>
        </div>`}
        <div class="status ${isAdmin ? 'admin-status' : ''}"><span class="status-badge"><span class="dot"></span>${profileOnly ? 'PROFILE' : docsOnly ? 'API DOCS' : isAdmin ? 'ADMIN MODE' : 'EMAIL APPROVED'}</span><span>${profileOnly ? 'Hanya admin login yang bisa edit.' : docsOnly ? 'Gunakan API key untuk akses endpoint.' : isAdmin ? 'Semua email terlihat.' : 'Siap menerima pesan masuk.'}</span></div>
      </div>
      ${profileOnly ? `<div class="panel profile-form">
        ${profileMessage ? `<div class="notice ok">${escapeHtml(profileMessage)}</div>` : ''}
        ${profileError ? `<div class="notice err">${escapeHtml(profileError)}</div>` : ''}
        <div class="profile-preview"><span class="avatar">${adminPicture ? `<img src="${escapeHtml(adminPicture)}" alt="">` : escapeHtml(adminName.slice(0, 1).toUpperCase())}</span><div><strong>${escapeHtml(adminName)}</strong><br><small>Administrator</small></div></div>
        <form method="post" action="/admin/profile">
          <label>Nama Admin<input name="name" value="${escapeHtml(adminName)}" placeholder="Admin name" required></label>
          <label>Picture URL<input name="picture" value="${escapeHtml(adminPicture)}" placeholder="https://.../avatar.png"></label>
          <label>Password Lama<input name="old_password" type="password" placeholder="Kosongkan kalau hanya ubah nama/picture"></label>
          <label>Password Baru<input name="new_password" type="password" placeholder="Isi kalau ingin ganti password"></label>
          <button type="submit">SIMPAN PROFILE</button>
        </form>
      </div>` : ''}
      ${docsOnly ? `<div class="panel api-docs" id="api-docs">
        <h2>API DOCS</h2>
        <p>Endpoint API private untuk baca inbox via script/admin tooling.</p>
        <div class="api-doc-grid">
          <div>
            <strong>Base URL</strong>
            <pre>http://mail.zcus.biz.id/api</pre>
          </div>
          <div>
            <strong>API Key</strong>
            <pre id="api-key-value">${escapeHtml(apiKey)}</pre>
            <button type="button" onclick="copyApiKey(this)">SALIN API KEY</button>
            <form method="post" action="/admin/api-key">
              <button type="submit">GENERATE API KEY</button>
            </form>
            <a class="btn ghost" href="/admin/docs">DOCS ASLI</a>
            <a class="btn ghost" href="/admin/docs/text">DOCS TEXT AI</a>
            <a class="btn ghost" href="/admin">← KEMBALI ADMIN</a>
          </div>
          ${docsTextOnly ? `<div>
            <strong>Text buat AI</strong>
            <pre>${escapeHtml(getApiDocsText(apiKey))}</pre>
          </div>` : `<div>
            <strong>Header wajib</strong>
            <pre>x-api-key: API_KEY_ANDA
Authorization: Bearer API_KEY_ANDA</pre>
          </div>
          <div>
            <strong>Query param</strong>
            <pre>api_key=API_KEY_ANDA</pre>
          </div>
          <div>
            <strong>Cek API</strong>
            <pre>GET /api</pre>
          </div>
          <div>
            <strong>Ambil semua email domain</strong>
            <pre>GET /api/messages/@domain.com
GET /api/messages/@zcus.biz.id</pre>
          </div>
          <div>
            <strong>Ambil email spesifik</strong>
            <pre>GET /api/messages/mail@domain.com
GET /api/messages/user@zcus.biz.id</pre>
          </div>
          <div>
            <strong>Contoh cURL</strong>
            <pre>curl -H "x-api-key: API_KEY_ANDA" "http://mail.zcus.biz.id/api/messages/user@gpt.zzzza.biz.id"

curl "http://mail.zcus.biz.id/api/messages/user@gpt.zzzza.biz.id?api_key=API_KEY_ANDA"</pre>
          </div>
          <div>
            <strong>Contoh URL</strong>
            <pre>http://mail.zcus.biz.id/api/messages/user@gpt.zzzza.biz.id?api_key=API_KEY_ANDA</pre>
          </div>
          <div>
            <strong>Contoh Node.js</strong>
            <pre>const API_KEY = 'API_KEY_ANDA';
const target = 'user@gpt.zzzza.biz.id';
const url = 'http://mail.zcus.biz.id/api/messages/' + encodeURIComponent(target);
const res = await fetch(url, {
  headers: { 'x-api-key': API_KEY }
});
const messages = await res.json();
console.log(messages);</pre>
          </div>
          <div>
            <strong>Contoh Python</strong>
            <pre>import urllib.parse
import requests

API_KEY = 'API_KEY_ANDA'
target = 'user@gpt.zzzza.biz.id'
url = 'http://mail.zcus.biz.id/api/messages/' + urllib.parse.quote(target)
res = requests.get(url, headers={'x-api-key': API_KEY})
print(res.json())</pre>
          </div>
          <div>
            <strong>Contoh PHP</strong>
            <pre>&lt;?php
$apiKey = 'API_KEY_ANDA';
$target = 'user@gpt.zzzza.biz.id';
$ch = curl_init('http://mail.zcus.biz.id/api/messages/' . urlencode($target));
curl_setopt($ch, CURLOPT_HTTPHEADER, ['x-api-key: ' . $apiKey]);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
$response = curl_exec($ch);
curl_close($ch);
var_dump(json_decode($response, true));</pre>
          </div>
          <div>
            <strong>Field response</strong>
            <pre>id, sender, recipient, subject, body, body_html, created_at</pre>
          </div>`}
        </div>
      </div>` : ''}
      ${docsOnly || profileOnly ? '' : renderInbox(emails, options)}
    </section>
  </main>
  <footer>© 2026 ZCUS Mail Engine</footer>
  <div class="confirm-backdrop" id="new-email-confirm" role="dialog" aria-modal="true" aria-labelledby="new-email-title">
    <div class="confirm-box">
      <div class="confirm-icon">!</div>
      <h2 id="new-email-title">Ganti Email?</h2>
      <p>Semua pesan di sesi ini akan hilang.</p>
      <div class="confirm-actions">
        <button onclick="generateNewEmail()">GANTI</button>
        <button class="cancel" onclick="closeNewEmailConfirm()">BATAL</button>
      </div>
    </div>
  </div>
  <div class="confirm-backdrop" id="domain-notify" role="dialog" aria-modal="true" aria-labelledby="domain-notify-title">
    <div class="confirm-box">
      <div class="confirm-icon">!</div>
      <h2 id="domain-notify-title">Domain Tidak Terdaftar</h2>
      <p id="domain-notify-text">Domain email nonaktif/tidak terdaftar. Dialihkan ke domain aktif.</p>
      <div class="confirm-actions">
        <button onclick="closeDomainNotify()">OK</button>
      </div>
    </div>
  </div>
  <script>
    let inboxLoading = false;
    if (localStorage.getItem('theme') === 'light') {
      document.body.classList.add('light');
      const toggle = document.getElementById('theme-toggle');
      if (toggle) toggle.textContent = '☾';
    }
    window.toggleTheme = function() {
      const isLight = document.body.classList.toggle('light');
      localStorage.setItem('theme', isLight ? 'light' : 'dark');
      const toggle = document.getElementById('theme-toggle');
      if (toggle) toggle.textContent = isLight ? '☾' : '☀';
    };
    window.toggleProfileMenu = function(event) {
      event.stopPropagation();
      document.getElementById('profile-dropdown')?.classList.toggle('open');
    };
    document.addEventListener('click', function() {
      document.getElementById('profile-dropdown')?.classList.remove('open');
    });
    window.openMail = function(button) {
      const card = button.closest('.mail-card');
      const content = card?.querySelector('.mail-content');
      const reader = document.getElementById('mail-reader');
      if (!card || !content || !reader) return;
      document.querySelectorAll('.mail-card.active').forEach((item) => item.classList.remove('active'));
      card.classList.add('active');
      reader.querySelector('.reader-head h2').textContent = content.dataset.subject || '(Tanpa Subjek)';
      reader.querySelector('.reader-head p').textContent = (content.dataset.sender || '') + ' → ' + (content.dataset.recipient || '');
      reader.querySelector('.reader-head small').textContent = content.dataset.date || '';
      reader.querySelector('.reader-body').innerHTML = content.innerHTML;
      document.body.classList.add('inbox-mode', 'reader-mode');
      document.getElementById('inbox')?.scrollIntoView({ block: 'start' });
    };
    window.toggleInboxView = function(open) {
      document.body.classList.toggle('inbox-mode', Boolean(open));
      document.body.classList.remove('reader-mode');
      if (open) {
        document.getElementById('inbox')?.scrollIntoView({ block: 'start' });
      }
    };
    window.confirmNewEmail = function() {
      document.getElementById('new-email-confirm')?.classList.add('show');
    };
    window.closeNewEmailConfirm = function() {
      document.getElementById('new-email-confirm')?.classList.remove('show');
    };
    window.closeDomainNotify = function() {
      document.getElementById('domain-notify')?.classList.remove('show');
    };
    const blockedDomainNotice = ${JSON.stringify(blockedDomainNotice)};
    if (blockedDomainNotice) {
      const box = document.getElementById('domain-notify');
      const text = document.getElementById('domain-notify-text');
      if (text) text.textContent = blockedDomainNotice;
      box?.classList.add('show');
    }
    window.copyApiKey = async function(button) {
      const key = document.getElementById('api-key-value')?.textContent.trim() || '';
      if (!key || key === 'BELUM DIGENERATE') return;
      await navigator.clipboard.writeText(key);
      button.textContent = '✓ TERSALIN';
    };
    window.generateNewEmail = function() {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      const n = Array.from(bytes, (byte) => (byte % 36).toString(36)).join('');
      document.cookie = 'mailbox=' + encodeURIComponent(n + '@zcus.biz.id') + '; Path=/; Max-Age=2592000; SameSite=Lax';
      location.href = '/';
    };
    window.refreshInbox = async function(event, force = false) {
      if (event) event.preventDefault();
      if (inboxLoading) return;
      inboxLoading = true;
      const inbox = document.getElementById('inbox');
      const wasInboxMode = document.body.classList.contains('inbox-mode');
      const wasReaderMode = document.body.classList.contains('reader-mode');
      const button = event?.currentTarget || event?.target;
      const oldText = button?.textContent;
      if (button) button.textContent = '↻ LOAD';
      try {
        const url = new URL(location.href);
        url.searchParams.set('partial', 'inbox');
        url.searchParams.set('_', Date.now().toString());
        if (force) url.searchParams.set('force', Date.now().toString());
        const res = await fetch(url.toString(), {
          headers: {
            'x-requested-with': 'fetch',
            'cache-control': 'no-cache, no-store, must-revalidate',
            pragma: 'no-cache',
          },
          cache: 'reload',
        });
        if (!res.ok) {
          location.reload();
          return;
        }
        const html = await res.text();
        if (inbox) inbox.outerHTML = html;
        else location.reload();
        document.body.classList.toggle('inbox-mode', wasInboxMode);
        document.body.classList.toggle('reader-mode', wasReaderMode && wasInboxMode);
      } catch (error) {
        location.reload();
      } finally {
        inboxLoading = false;
        if (button && oldText) button.textContent = oldText;
      }
    };
    // Backoff + visibility-aware auto-refresh (hemat D1 read).
    let refreshTimer = null;
    let refreshCountdown = 30;
    const countdownEl = document.getElementById('refresh-countdown');
    const updateCountdown = () => {
      if (!countdownEl) return;
      countdownEl.textContent = refreshCountdown + 's';
    };
    const tick = setInterval(() => {
      if (!document.hidden) {
        refreshCountdown = Math.max(0, refreshCountdown - 1);
        updateCountdown();
      }
    }, 1000);
    window.addEventListener('beforeunload', () => { clearInterval(tick); clearTimeout(refreshTimer); });
    updateCountdown();
    const scheduleNextRefresh = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        if (document.hidden || !document.getElementById('inbox')) {
          refreshCountdown = 30;
          updateCountdown();
          scheduleNextRefresh();
          return;
        }
        window.refreshInbox(null, false).finally(() => {
          refreshCountdown = 30;
          updateCountdown();
          scheduleNextRefresh();
        });
      }, 30_000);
    };
    scheduleNextRefresh();
  </script>
</body>
</html>`;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // --- Fast path: auto-refresh inbox (partial=inbox) ---
    // Hindari schema bootstrap / getAdminSettings / getUserFromSession / logAudit
    // yang menambah ~6 D1 read per request. Auto-refresh tiap 15s sebelumnya
    // yang bikin rows read jebol.
    if (
      request.method === 'GET' &&
      url.searchParams.get('partial') === 'inbox' &&
      !url.pathname.startsWith('/api') &&
      !url.pathname.startsWith('/admin') &&
      !url.pathname.startsWith('/auth')
    ) {
      const cookie = request.headers.get('cookie') || '';
      const cookieEmail = decodeURIComponent(getCookieValue(cookie, 'mailbox') || '').trim().toLowerCase();
      const queryEmail = (url.searchParams.get('email') || '').trim().toLowerCase();
      const pathParts = decodeURIComponent(url.pathname).split('/').filter(Boolean);
      const pathEmail = (pathParts.find((part) => part.includes('@')) || '').trim().toLowerCase();
      const activeAddress = (isValidMailbox(queryEmail) && queryEmail)
        || (isValidMailbox(pathEmail) && pathEmail)
        || (isValidMailbox(cookieEmail) && cookieEmail)
        || '';

      if (!activeAddress) {
        return new Response('<!-- partial=no-mailbox -->', {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }

      try {
        const { results } = await env.tempmail_db.prepare(
          `SELECT recipient, sender, subject, body_text, body_html, created_at
           FROM emails
           WHERE lower(recipient) = lower(?)
           ORDER BY created_at DESC
           LIMIT 50`
        ).bind(activeAddress).all();

        return new Response(renderInbox(results || [], { address: activeAddress }), {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-tempmail-fast': '1',
          },
        });
      } catch (error) {
        return new Response('<!-- partial=error -->', {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
    }

    await ensureSchemaOnce(env);
    await ensureBootstrapOnce(env);

    const adminPassword = env.ADMIN_PASSWORD || '';
    const settings = await getAdminSettingsCached(env);
    const profile = adminProfileFromSettings(settings);
    const defaultPasswordHash = adminPassword ? await sha256(adminPassword) : '';
    const activePasswordHash = settings.admin_password_hash || defaultPasswordHash;
    const adminToken = activePasswordHash;
    const cookie = request.headers.get('cookie') || '';
    const adminCookie = adminToken.length > 0 && cookie.includes(`admin_session=${adminToken}`);
    const currentUser = await getUserFromSession(env, request);

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api')) {
      return new Response(null, { status: 204, headers: apiHeaders });
    }

    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'tempmail-worker' });
    }

    if (url.pathname.startsWith('/auth/oauth/')) {
      const provider = url.pathname.split('/').pop();
      const config = getOauthConfig(env, provider, url.origin);
      if (!config || !config.clientId || !config.clientSecret) {
        return new Response(renderUserLogin('OAuth provider belum dikonfigurasi.'));
      }
      const state = oauthState(provider);
      const authUrl = new URL(config.authUrl);
      authUrl.searchParams.set('client_id', config.clientId);
      authUrl.searchParams.set('redirect_uri', config.redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', config.scope);
      authUrl.searchParams.set('state', state);

      return new Response(null, {
        status: 302,
        headers: {
          location: authUrl.toString(),
          'set-cookie': `oauth_state=${encodeURIComponent(state)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
        },
      });
    }

    if (url.pathname.startsWith('/auth/callback/')) {
      const provider = url.pathname.split('/').pop();
      const config = getOauthConfig(env, provider, url.origin);
      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      const cookieState = decodeURIComponent(getCookieValue(cookie, 'oauth_state') || '').trim();

      if (!config || !code || !state || state !== cookieState) {
        return new Response(renderUserLogin('OAuth callback tidak valid.'), {
          status: 400,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }

      try {
        const accessToken = await fetchOauthToken(config, code);
        const profileData = await fetchOauthProfile(provider, config, accessToken);
        const user = await upsertOauthUser(env, provider, profileData);
        const sessionToken = await createUserSession(env, user, request);

        await logAudit(env, {
          userId: user.id,
          actorEmail: user.email,
          ip: getClientIp(request),
          action: 'auth.oauth_login',
          target: user.email,
          detail: `provider=${provider}`,
        });

        const oauthHeaders = new Headers();
        oauthHeaders.set('location', '/');
        oauthHeaders.append('set-cookie', 'oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
        oauthHeaders.append('set-cookie', `user_session=${encodeURIComponent(sessionToken)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`);

        return new Response(null, {
          status: 302,
          headers: oauthHeaders,
        });
      } catch (error) {
        return new Response(renderUserLogin(`OAuth gagal: ${error.message || 'unknown'}`), {
          status: 400,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
    }

    if (url.pathname === '/auth/login') {
      return new Response(null, {
        status: 302,
        headers: { location: '/login' },
      });
    }

    if (url.pathname === '/login' && request.method === 'GET') {
      return new Response(renderUserLogin(), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/login' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const login = (form.get('login') || '').trim().toLowerCase();
      const password = form.get('password') || '';
      const passwordHash = await sha256(password);

      const { results } = await env.tempmail_db.prepare(
        `SELECT id, email, username, role, status, provider
         FROM users
         WHERE lower(email) = lower(?) OR lower(username) = lower(?)
         LIMIT 1`
      ).bind(login, login).all();

      const user = (results || [])[0] || null;
      if (!user || user.status !== 'active') {
        return new Response(renderUserLogin('User tidak ditemukan / nonaktif.'), {
          status: 401,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }

      const { results: passwordRows } = await env.tempmail_db.prepare(
        `SELECT password_hash FROM users WHERE id = ? LIMIT 1`
      ).bind(user.id).all();
      const storedHash = passwordRows?.[0]?.password_hash || '';

      if (!storedHash || storedHash !== passwordHash) {
        return new Response(renderUserLogin('Password salah.'), {
          status: 401,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }

      const sessionToken = await createUserSession(env, user, request);
      await logAudit(env, {
        userId: user.id,
        actorEmail: user.email,
        ip: getClientIp(request),
        action: 'auth.login',
        target: user.email,
        detail: `provider=${user.provider || 'password'}`,
      });

      return new Response(null, {
        status: 302,
        headers: {
          location: '/',
          'set-cookie': `user_session=${encodeURIComponent(sessionToken)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`,
        },
      });
    }

    if (url.pathname === '/auth/register') {
      return new Response(null, {
        status: 302,
        headers: { location: '/register' },
      });
    }

    if (url.pathname === '/register' && request.method === 'GET') {
      return new Response(renderUserRegister(), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/register' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const email = (form.get('email') || '').trim().toLowerCase();
      const username = (form.get('username') || '').trim().toLowerCase();
      const password = form.get('password') || '';

      if (!isValidApiEmail(email) || username.length < 3 || password.length < 6) {
        return new Response(renderUserRegister('Data tidak valid. Minimal username 3 dan password 6 karakter.'), {
          status: 400,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }

      try {
        await env.tempmail_db.prepare(
          `INSERT INTO users (email, username, password_hash, role, status, provider, created_at, updated_at)
           VALUES (?, ?, ?, 'user', 'active', 'password', datetime('now'), datetime('now'))`
        ).bind(email, username, await sha256(password)).run();
      } catch (error) {
        return new Response(renderUserRegister('Email/username sudah dipakai.'), {
          status: 409,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }

      await logAudit(env, {
        actorEmail: email,
        ip: getClientIp(request),
        action: 'auth.register',
        target: email,
        detail: 'provider=password',
      });

      return new Response(renderUserLogin('', 'Registrasi berhasil. Silakan login.'), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/auth/logout') {
      return new Response(null, {
        status: 302,
        headers: { location: '/logout' },
      });
    }

    if (url.pathname === '/logout') {
      const sessionToken = decodeURIComponent(getCookieValue(cookie, 'user_session') || '').trim();
      await invalidateSession(env, sessionToken);
      return new Response(null, {
        status: 302,
        headers: {
          location: '/login',
          'set-cookie': 'user_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
        },
      });
    }

    if (url.pathname.startsWith('/api')) {
      if (!(await isValidApiKey(request, env))) {
        return jsonResponse({ ok: false, error: 'API key tidak valid.' }, { status: 401 });
      }
    }

    if (url.pathname === '/api') {
      return jsonResponse({
        ok: true,
        service: 'zcusmail-api',
        endpoints: {
          messagesByEmail: '/api/messages/mail@domain.com',
          messagesByDomain: '/api/messages/@domain.com',
        },
        auth: {
          header: 'x-api-key: API_KEY_ANDA',
          bearer: 'Authorization: Bearer API_KEY_ANDA',
          query: 'api_key=API_KEY_ANDA',
        },
      });
    }

    if (url.pathname.startsWith('/api/messages')) {
      const target = parseApiTarget(url.pathname);
      if (!target) {
        return jsonResponse({ ok: false, error: 'Target email/domain tidak valid.' }, { status: 400 });
      }

      try {
        const statement = target.type === 'domain'
          ? env.tempmail_db.prepare(
              `SELECT id, recipient, sender, subject, body_text, body_html, created_at
               FROM emails
               WHERE lower(recipient) LIKE lower(?)
               ORDER BY created_at DESC
               LIMIT 100`
            ).bind(`%@${target.value}`)
          : env.tempmail_db.prepare(
              `SELECT id, recipient, sender, subject, body_text, body_html, created_at
               FROM emails
               WHERE lower(recipient) = lower(?)
               ORDER BY created_at DESC
               LIMIT 50`
            ).bind(target.value);

        const { results } = await statement.all();
        return jsonResponse((results || []).map(mapApiEmail));
      } catch (error) {
        console.error('❌ API gagal membaca email:', error);
        return jsonResponse({ ok: false, error: 'Gagal membaca email.' }, { status: 500 });
      }
    }

    const isAdminUser = currentUser?.role === 'admin';

    if (url.pathname === '/admin/logout') {
      const sessionToken = decodeURIComponent(getCookieValue(cookie, 'user_session') || '').trim();
      await invalidateSession(env, sessionToken);
      return new Response(null, {
        status: 302,
        headers: {
          location: '/login',
          'set-cookie': 'user_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
        },
      });
    }

    if (url.pathname === '/admin/api-key' && request.method === 'POST') {
      if (!isAdminUser) {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }

      const apiKey = await generateApiKey(env);
      await saveActiveGeneratedApiKey(env, apiKey);
      return new Response(null, {
        status: 302,
        headers: {
          location: '/admin/docs',
          'set-cookie': `api_key=${encodeURIComponent(apiKey)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`,
        },
      });
    }

    if (url.pathname === '/admin/sync-domains' && request.method === 'POST') {
      if (!isAdminUser) {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }

      try {
        const synced = await syncCloudflareDomains(env);
        console.log(`✅ Sync domain Cloudflare: ${synced.join(', ') || 'kosong'}`);
      } catch (error) {
        console.error('❌ Sync domain Cloudflare gagal:', error);
      }

      return new Response(null, {
        status: 302,
        headers: { location: '/admin' },
      });
    }

    if (url.pathname === '/admin/users/status' && request.method === 'POST') {
      if (!isAdminUser) {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }

      const form = new URLSearchParams(await request.text());
      const userId = Number.parseInt(String(form.get('id') || ''), 10);
      const status = String(form.get('status') || '').trim().toLowerCase();
      if (!Number.isInteger(userId) || !['active', 'disabled'].includes(status)) {
        return new Response(null, { status: 302, headers: { location: '/admin/manage' } });
      }

      await setUserStatus(env, userId, status);
      await logAudit(env, {
        userId: currentUser?.id || null,
        actorEmail: currentUser?.email || '',
        ip: getClientIp(request),
        action: 'admin.user.status',
        target: String(userId),
        detail: `status=${status}`,
      });

      return new Response(null, {
        status: 302,
        headers: { location: '/admin/manage' },
      });
    }

    if (url.pathname === '/admin/domains/add' && request.method === 'POST' ) {
      if (!isAdminUser) return new Response(null, { status: 302, headers: { location: '/login' } });
      const form = new URLSearchParams(await request.text());
      const domain = String(form.get('domain') || '').trim().toLowerCase();
      if (isValidApiDomain(domain)) {
        await addDomain(env, domain);
        await logAudit(env, { userId: currentUser?.id || null, actorEmail: currentUser?.email || '', ip: getClientIp(request), action: 'admin.domain.add', target: domain, detail: '' });
      }
      return new Response(null, { status: 302, headers: { location: '/admin/manage' } });
    }

    if (url.pathname === '/admin/domains/edit' && request.method === 'POST') {
      if (!isAdminUser) return new Response(null, { status: 302, headers: { location: '/login' } });
      const form = new URLSearchParams(await request.text());
      const oldDomain = String(form.get('old_domain') || '').trim().toLowerCase();
      const newDomain = String(form.get('new_domain') || '').trim().toLowerCase();
      if (isValidApiDomain(oldDomain) && isValidApiDomain(newDomain)) {
        await updateDomain(env, oldDomain, newDomain);
        await logAudit(env, { userId: currentUser?.id || null, actorEmail: currentUser?.email || '', ip: getClientIp(request), action: 'admin.domain.edit', target: oldDomain, detail: `to=${newDomain}` });
      }
      return new Response(null, { status: 302, headers: { location: '/admin/manage' } });
    }

    if (url.pathname === '/admin/domains/status' && request.method === 'POST') {
      if (!isAdminUser) return new Response(null, { status: 302, headers: { location: '/login' } });
      const form = new URLSearchParams(await request.text());
      const domain = String(form.get('domain') || '').trim().toLowerCase();
      const status = String(form.get('status') || '').trim().toLowerCase();
      if (isValidApiDomain(domain) && ['active', 'disabled'].includes(status)) {
        await setDomainStatus(env, domain, status);
        await logAudit(env, { userId: currentUser?.id || null, actorEmail: currentUser?.email || '', ip: getClientIp(request), action: 'admin.domain.status', target: domain, detail: `status=${status}` });
      }
      return new Response(null, { status: 302, headers: { location: '/admin/manage' } });
    }

    if (url.pathname === '/admin/domains/delete' && request.method === 'POST') {
      if (!isAdminUser) return new Response(null, { status: 302, headers: { location: '/login' } });
      const form = new URLSearchParams(await request.text());
      const domain = String(form.get('domain') || '').trim().toLowerCase();
      if (isValidApiDomain(domain)) {
        await deleteDomain(env, domain);
        await logAudit(env, { userId: currentUser?.id || null, actorEmail: currentUser?.email || '', ip: getClientIp(request), action: 'admin.domain.delete', target: domain, detail: '' });
      }
      return new Response(null, { status: 302, headers: { location: '/admin/manage' } });
    }

    if (url.pathname === '/admin/manage' || url.pathname === '/admin/users') {
      if (!isAdminUser) {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }

      const [users, logs, domains, mailActivities] = await Promise.all([
        listUsers(env),
        listAuditLogs(env),
        getManagedDomains(env),
        listMailActivity(env),
      ]);

      return new Response(renderAdminUsers(users, logs, domains, mailActivities), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/admin/login' && request.method === 'POST') {
      return new Response(null, { status: 302, headers: { location: '/login' } });
    }

    if (url.pathname === '/admin/profile') {
      if (!isAdminUser) {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }

      if (request.method === 'POST') {
        const form = new URLSearchParams(await request.text());
        const name = (form.get('name') || 'Admin').trim().slice(0, 40) || 'Admin';
        const picture = (form.get('picture') || '').trim().slice(0, 500);
        const oldPassword = form.get('old_password') || '';
        const newPassword = form.get('new_password') || '';

        await setAdminSetting(env, 'admin_name', name);
        await setAdminSetting(env, 'admin_picture', picture);

        if (newPassword) {
          const { results: passwordRows } = await env.tempmail_db.prepare(
            `SELECT password_hash FROM users WHERE id = ? LIMIT 1`
          ).bind(currentUser.id).all();
          const storedHash = passwordRows?.[0]?.password_hash || '';

          if (!oldPassword || await sha256(oldPassword) !== storedHash) {
            return new Response(renderAdminProfile({ name, picture }, '', 'Password lama salah.'), {
              status: 401,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            });
          }

          await env.tempmail_db.prepare(
            `UPDATE users
             SET password_hash = ?, updated_at = datetime('now')
             WHERE id = ?`
          ).bind(await sha256(newPassword), currentUser.id).run();
          await logAudit(env, {
            userId: currentUser.id,
            actorEmail: currentUser.email,
            ip: getClientIp(request),
            action: 'admin.profile.password',
            target: currentUser.email,
            detail: 'password_updated',
          });

          return new Response(renderAdminProfile({ name, picture }, 'Profile dan password berhasil disimpan.'), {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }

        return new Response(renderAdminProfile({ name, picture }, 'Profile berhasil disimpan.'), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }

      return new Response(renderAdminProfile(profile), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/admin/docs' || url.pathname === '/admin/docs/text') {
      if (!isAdminUser) {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }

      const generatedKey = decodeURIComponent(getCookieValue(cookie, 'api_key') || '');
      return new Response(renderAdminDocs(generatedKey || env.API_KEY || '', profile, url.pathname.endsWith('/text') ? 'text' : 'visual'), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/admin') {
      if (!isAdminUser) {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }

      try {
        const selectedDomain = (url.searchParams.get('domain') || '').trim().toLowerCase();
        const domains = await getDomains(env);
        const query = selectedDomain
          ? env.tempmail_db.prepare(
              `SELECT recipient, sender, subject, body_text, body_html, created_at
               FROM emails
               WHERE lower(recipient) LIKE lower(?)
               ORDER BY created_at DESC
               LIMIT 100`
            ).bind(`%@${selectedDomain}`)
          : env.tempmail_db.prepare(
              `SELECT recipient, sender, subject, body_text, body_html, created_at
               FROM emails
               ORDER BY created_at DESC
               LIMIT 100`
            );
        const { results } = await query.all();

        const data = results || [];
        const options = { address: 'admin@zcus.biz.id', isAdmin: true, adminName: profile.name, adminPicture: profile.picture, domains, selectedDomain };
        const html = url.searchParams.get('partial') === 'inbox'
          ? renderInbox(data, options)
          : renderDashboard(data, options);

        return new Response(html, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      } catch (error) {
        console.error('❌ Gagal membaca admin inbox:', error);
        return new Response(renderDashboard([], { address: 'admin@zcus.biz.id', isAdmin: true, adminName: profile.name, adminPicture: profile.picture, domains: [], selectedDomain: '' }), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
    }

    if (!currentUser) {
      return new Response(null, {
        status: 302,
        headers: { location: '/login' },
      });
    }

    const activeAddress = parseMailbox(url, cookie);
    const activeDomain = activeAddress.split('@').pop()?.toLowerCase() || '';
    const mailboxCookie = `mailbox=${encodeURIComponent(activeAddress)}; Path=/; Max-Age=2592000; SameSite=Lax`;

    if (!(await isDomainAllowed(env, activeDomain))) {
      const fallbackDomain = await getRandomActiveDomain(env);
      const fallbackAddress = `${randomMailboxLocalPart(8)}@${fallbackDomain}`.toLowerCase();

      await logAudit(env, {
        userId: currentUser.id,
        actorEmail: currentUser.email,
        ip: getClientIp(request),
        action: 'mailbox.redirect_blocked_domain',
        target: activeAddress,
        detail: `domain=${activeDomain}; redirect=${fallbackAddress}; reason=not_active_or_not_registered`,
      });

      const notice = `Domain ${activeDomain} tidak terdaftar/nonaktif. Dialihkan ke ${fallbackAddress}.`;
      const redirectHeaders = new Headers();
      redirectHeaders.set('location', `/${fallbackAddress}`);
      redirectHeaders.append('set-cookie', `mailbox=${encodeURIComponent(fallbackAddress)}; Path=/; Max-Age=2592000; SameSite=Lax`);
      redirectHeaders.append('set-cookie', `flash_notice=${encodeURIComponent(notice)}; Path=/; Max-Age=20; SameSite=Lax`);

      return new Response(null, {
        status: 302,
        headers: redirectHeaders,
      });
    }

    try {
      await logAudit(env, {
        userId: currentUser.id,
        actorEmail: currentUser.email,
        ip: getClientIp(request),
        action: 'mailbox.view',
        target: activeAddress,
        detail: `username=${currentUser.username}`,
      });

      const { results } = await env.tempmail_db.prepare(
        `SELECT recipient, sender, subject, body_text, body_html, created_at
         FROM emails
         WHERE lower(recipient) = lower(?)
         ORDER BY created_at DESC
         LIMIT 50`
      ).bind(activeAddress).all();

      const data = results || [];
      const flashNotice = decodeURIComponent(getCookieValue(cookie, 'flash_notice') || '');
      const options = {
        address: activeAddress,
        blockedDomainNotice: flashNotice,
      };
      const html = url.searchParams.get('partial') === 'inbox'
        ? renderInbox(data, options)
        : renderDashboard(data, options);

      const headers = new Headers();
      headers.set('content-type', 'text/html; charset=utf-8');
      headers.append('set-cookie', mailboxCookie);
      headers.append('set-cookie', 'flash_notice=; Path=/; Max-Age=0; SameSite=Lax');

      return new Response(html, {
        headers,
      });
    } catch (error) {
      console.error('❌ Gagal membaca email:', error);

      return new Response(renderDashboard([], { address: activeAddress }), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': mailboxCookie,
        },
      });
    }
  },

  async email(message, env, ctx) {
    try {
      const parser = new PostalMime();
      const parsedEmail = await parser.parse(message.raw);

      const from = message.from;
      const to = message.to;
      const subject = parsedEmail.subject || '(Tanpa Subjek)';
      const bodyHtml = parsedEmail.html ? sanitizeEmailHtml(parsedEmail.html) : '';
      const rawBody = parsedEmail.text || htmlToReadableText(bodyHtml) || '';
      const bodyText = cleanEmailBody(rawBody);
      const toDomain = String(to || '').split('@').pop()?.toLowerCase() || '';

      if (!(await isDomainAllowed(env, toDomain))) {
        message.setReject('Mailbox domain nonaktif atau tidak terdaftar');
        return;
      }

      await env.tempmail_db.prepare(
        `INSERT INTO emails (recipient, sender, subject, body_text, body_html, created_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))`
      )
      .bind(to, from, subject, bodyText, bodyHtml)
      .run();

      console.log(`✅ Email tersimpan: ${to} dari ${from}`);
    } catch (error) {
      console.error('❌ Gagal memproses email:', error);
      // Jangan throw di Email Worker. Throw akan dianggap temporary failure oleh Email Routing.
    }
  }
};