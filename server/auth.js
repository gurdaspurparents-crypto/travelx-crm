const crypto = require('crypto');

const COOKIE_NAME = 'travelx_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_ATTEMPTS = 15;

// In-memory rate limiter for login attempts (per IP)
const loginAttempts = new Map();

// Initial scrypt hashes only — plaintext passwords are NEVER stored in code or git.
// Any env var (ADMIN_PASSWORD, SIMRAN_PASSWORD, YUG_PASSWORD, MARKETING_PASSWORD) overrides initial seed.
const DEFAULT_USERS = [
  {
    id: 'admin',
    username: 'admin',
    display_name: 'Owner / Admin',
    role: 'Admin / Owner',
    envKey: 'ADMIN_PASSWORD',
    defaultHash: 'scrypt:83490438ddfd8e13521aa46d6d3107b6:591c33cfc588d54ddb3331c43682a73afcf403d55ef0284e7a2af15bec5b46f44e56a8f9fba6d72acc69697783cfcf9a3fb31ea0f2c00dbbd8f25934a8641045',
    is_active: 1
  },
  {
    id: 'simran',
    username: 'simran',
    display_name: 'Simranjit Kaur',
    role: 'Telephonic Executive',
    envKey: 'SIMRAN_PASSWORD',
    defaultHash: 'scrypt:d80c95c878d897dd35946d4cfbd369b1:9a06e051db507bc2c8cc84d10a8eb684388a3811c144bce71c25916641e62ae7876cc28275c5179807c14ac58fdb67f236ea843e015c830731d3e86c18935374',
    is_active: 1
  },
  {
    id: 'yug',
    username: 'yug',
    display_name: 'Yug',
    role: 'Yug (Calling Executive)',
    envKey: 'YUG_PASSWORD',
    defaultHash: 'scrypt:ac49310a6eba4d750187a7b7fba9ec2f:470ce0cf853421bcb008f73a2ff2d28e437e43fa94854073a14112453d03db466f4a72fcd34c0870e663a9b12200dbd4724708c28f46f7688f6c556214ad8929',
    is_active: 1
  },
  {
    // Permanently disabled/blocked by default (former employee)
    id: 'bikram',
    username: 'bikram',
    display_name: 'Bikramjit Singh (Blocked)',
    role: 'Marketing Executive',
    envKey: 'MARKETING_PASSWORD',
    defaultHash: 'scrypt:6e35ae0b2f94601587ac53cc17243abe:8190099c72e3c14c0c2e9e2044f41a6aa849dde8ad007cfef1a285b2fe9e09e867d67b8a6c02bd6deb3e5411360f0799296426c47470672f5f696c2837d6b59c',
    is_active: 0
  }
];

const ALLOWED_ROLES = [
  'Admin / Owner',
  'Telephonic Executive',
  'Yug (Calling Executive)',
  'Marketing Executive'
];

let cachedSessionSecret = null;

function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainPassword), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(plainPassword, storedHash) {
  if (!plainPassword || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, keyHex] = parts;
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(String(plainPassword), salt, keyBuf.length, { N: 16384, r: 8, p: 1 });
    if (derivedBuf.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, keyBuf);
  } catch (_) {
    return false;
  }
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input) {
  return Buffer.from(input, 'base64url').toString('utf8');
}

async function getSessionSecret(dbGet, dbRun) {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  if (cachedSessionSecret) return cachedSessionSecret;

  const row = await dbGet(`SELECT value FROM auth_config WHERE key = 'session_secret'`).catch(() => null);
  if (row && row.value) {
    cachedSessionSecret = row.value;
    return cachedSessionSecret;
  }

  const generated = crypto.randomBytes(32).toString('hex');
  await dbRun(
    `INSERT OR REPLACE INTO auth_config (key, value, updated_at) VALUES ('session_secret', ?, ?)`,
    [generated, new Date().toISOString()]
  ).catch(() => {});
  cachedSessionSecret = generated;
  return cachedSessionSecret;
}

function signToken(payload, secret) {
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  try {
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(base64UrlDecode(payloadB64));
    if (!payload || !payload.uid || !payload.exp) return null;
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch (_) {
      out[key] = val;
    }
  });
  return out;
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = (req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function setSessionCookie(req, res, token) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    return { allowed: true };
  }
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    const retryAfterSec = Math.ceil((LOGIN_WINDOW_MS - (now - entry.windowStart)) / 1000);
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

function recordFailedAttempt(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    loginAttempts.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
}

function clearFailedAttempts(ip) {
  loginAttempts.delete(ip);
}

function sanitizeUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    role: u.role,
    is_active: Number(u.is_active) === 1,
    token_version: Number(u.token_version || 1),
    updated_at: u.updated_at,
    last_login_at: u.last_login_at || null
  };
}

async function ensureAuthSchemaAndUsers(dbRun, dbGet) {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS auth_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS crm_users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_active INTEGER DEFAULT 1,
      token_version INTEGER DEFAULT 1,
      updated_at TEXT NOT NULL,
      last_login_at TEXT
    );
  `);

  const now = new Date().toISOString();

  for (const def of DEFAULT_USERS) {
    const existing = await dbGet(`SELECT id FROM crm_users WHERE id = ? OR LOWER(username) = LOWER(?)`, [def.id, def.username]);
    const envPw = process.env[def.envKey];

    if (!existing) {
      const pwHash = envPw && envPw.trim().length >= 4 ? hashPassword(envPw.trim()) : def.defaultHash;
      await dbRun(
        `INSERT INTO crm_users (id, username, display_name, role, password_hash, is_active, token_version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
        [def.id, def.username, def.display_name, def.role, pwHash, def.is_active, now]
      );
    } else if (def.id === 'bikram' && envPw && envPw.trim().length >= 4) {
      // Only update bikram if owner explicitly sets MARKETING_PASSWORD env var; otherwise keep DB state
    }
  }

  // Ensure session secret exists
  await getSessionSecret(dbGet, dbRun);
}

async function getAuthenticatedUser(req, dbGet, dbRun) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[COOKIE_NAME];
  if (!token) return null;

  const secret = await getSessionSecret(dbGet, dbRun);
  const payload = verifyToken(token, secret);
  if (!payload) return null;

  const user = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [payload.uid]).catch(() => null);
  if (!user) return null;
  if (Number(user.is_active) !== 1) return null;
  if (Number(user.token_version || 1) !== Number(payload.tv || 0)) return null;

  return user;
}

function registerAuthRoutes(app, { db, dbRun, dbAll, dbGet, syncLocalBackupFile, scheduleBackup }) {
  const triggerAuthBackup = () => {
    try {
      if (typeof syncLocalBackupFile === 'function') syncLocalBackupFile(db).catch(() => {});
      if (typeof scheduleBackup === 'function') scheduleBackup(db);
    } catch (_) {}
  };

  // Current session check (public — never leaks sensitive data)
  app.get('/api/auth/me', async (req, res) => {
    try {
      const user = await getAuthenticatedUser(req, dbGet, dbRun);
      if (!user) {
        return res.json({ success: true, authenticated: false, user: null });
      }
      res.json({ success: true, authenticated: true, user: sanitizeUser(user) });
    } catch (err) {
      res.status(500).json({ success: false, error: 'Auth check failed' });
    }
  });

  // Login (public, rate-limited)
  app.post('/api/auth/login', async (req, res) => {
    try {
      const ip = getClientIp(req);
      const rate = checkRateLimit(ip);
      if (!rate.allowed) {
        return res.status(429).json({
          success: false,
          error: `Too many failed attempts. Please try again in ${Math.ceil(rate.retryAfterSec / 60)} minute(s).`
        });
      }

      const rawUsername = String(req.body?.username || '').trim().toLowerCase();
      const rawPassword = String(req.body?.password || '');

      if (!rawUsername || !rawPassword) {
        return res.status(400).json({ success: false, error: 'Username and password are required.' });
      }

      const user = await dbGet(`SELECT * FROM crm_users WHERE LOWER(username) = ?`, [rawUsername]);
      if (!user) {
        recordFailedAttempt(ip);
        return res.status(401).json({ success: false, error: 'Invalid username or password.' });
      }

      if (Number(user.is_active) !== 1) {
        recordFailedAttempt(ip);
        return res.status(403).json({
          success: false,
          error: 'This account has been disabled by Admin. Access is blocked.'
        });
      }

      const valid = verifyPassword(rawPassword, user.password_hash);
      if (!valid) {
        recordFailedAttempt(ip);
        return res.status(401).json({ success: false, error: 'Invalid username or password.' });
      }

      clearFailedAttempts(ip);

      const now = new Date().toISOString();
      await dbRun(`UPDATE crm_users SET last_login_at = ? WHERE id = ?`, [now, user.id]).catch(() => {});
      user.last_login_at = now;

      const secret = await getSessionSecret(dbGet, dbRun);
      const token = signToken(
        {
          uid: user.id,
          username: user.username,
          role: user.role,
          tv: Number(user.token_version || 1),
          exp: Date.now() + SESSION_TTL_MS
        },
        secret
      );
      setSessionCookie(req, res, token);

      res.json({ success: true, user: sanitizeUser(user) });
    } catch (err) {
      res.status(500).json({ success: false, error: 'Login failed. Please try again.' });
    }
  });

  // Logout (public)
  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ success: true });
  });

  // Auth guard middleware for ALL subsequent /api/* routes
  const requireAuth = async (req, res, next) => {
    try {
      const user = await getAuthenticatedUser(req, dbGet, dbRun);
      if (!user) {
        clearSessionCookie(req, res);
        return res.status(401).json({
          success: false,
          code: 'UNAUTHORIZED',
          error: 'Authentication required. Please log in.'
        });
      }
      req.user = sanitizeUser(user);
      next();
    } catch (err) {
      res.status(500).json({ success: false, error: 'Authentication verification failed' });
    }
  };

  const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== 'Admin / Owner') {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        error: 'Admin / Owner access required.'
      });
    }
    next();
  };

  // Self-service password change (any logged-in user)
  app.post('/api/auth/change-password', requireAuth, async (req, res) => {
    try {
      const currentPassword = String(req.body?.current_password || '');
      const newPassword = String(req.body?.new_password || '');

      if (!currentPassword || !newPassword) {
        return res.status(400).json({ success: false, error: 'Current password and new password are required.' });
      }
      if (newPassword.length < 4) {
        return res.status(400).json({ success: false, error: 'New password must be at least 4 characters.' });
      }

      const dbUser = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [req.user.id]);
      if (!dbUser || !verifyPassword(currentPassword, dbUser.password_hash)) {
        return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
      }

      const newHash = hashPassword(newPassword);
      const nextTv = Number(dbUser.token_version || 1) + 1;
      const now = new Date().toISOString();

      await dbRun(
        `UPDATE crm_users SET password_hash = ?, token_version = ?, updated_at = ? WHERE id = ?`,
        [newHash, nextTv, now, dbUser.id]
      );

      // Re-issue cookie for the current device so the user stays logged in while other devices are logged out
      const secret = await getSessionSecret(dbGet, dbRun);
      const newToken = signToken(
        {
          uid: dbUser.id,
          username: dbUser.username,
          role: dbUser.role,
          tv: nextTv,
          exp: Date.now() + SESSION_TTL_MS
        },
        secret
      );
      setSessionCookie(req, res, newToken);

      triggerAuthBackup();
      res.json({ success: true, message: 'Password updated successfully. All other devices have been logged out.' });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ===== ADMIN USER & ACCESS MANAGEMENT =====

  app.get('/api/auth/users', requireAuth, requireAdmin, async (req, res) => {
    try {
      const rows = await dbAll(`SELECT * FROM crm_users ORDER BY CASE role WHEN 'Admin / Owner' THEN 1 WHEN 'Telephonic Executive' THEN 2 WHEN 'Yug (Calling Executive)' THEN 3 ELSE 4 END, username ASC`);
      res.json({ success: true, users: rows.map(sanitizeUser) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/auth/users', requireAuth, requireAdmin, async (req, res) => {
    try {
      const username = String(req.body?.username || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
      const displayName = String(req.body?.display_name || '').trim();
      const role = String(req.body?.role || '').trim();
      const password = String(req.body?.password || '');

      if (!username || username.length < 3) {
        return res.status(400).json({ success: false, error: 'Username must be at least 3 letters/numbers.' });
      }
      if (!displayName) {
        return res.status(400).json({ success: false, error: 'Display name is required.' });
      }
      if (!ALLOWED_ROLES.includes(role)) {
        return res.status(400).json({ success: false, error: 'Invalid role selected.' });
      }
      if (password.length < 4) {
        return res.status(400).json({ success: false, error: 'Password must be at least 4 characters.' });
      }

      const existing = await dbGet(`SELECT id FROM crm_users WHERE LOWER(username) = ? OR id = ?`, [username, username]);
      if (existing) {
        return res.status(409).json({ success: false, error: 'A user with this username already exists.' });
      }

      const pwHash = hashPassword(password);
      const now = new Date().toISOString();
      await dbRun(
        `INSERT INTO crm_users (id, username, display_name, role, password_hash, is_active, token_version, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
        [username, username, displayName, role, pwHash, now]
      );

      triggerAuthBackup();
      const created = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [username]);
      res.json({ success: true, user: sanitizeUser(created) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.put('/api/auth/users/:id/password', requireAuth, requireAdmin, async (req, res) => {
    try {
      const targetId = req.params.id;
      const newPassword = String(req.body?.new_password || '');
      if (newPassword.length < 4) {
        return res.status(400).json({ success: false, error: 'Password must be at least 4 characters.' });
      }

      const target = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [targetId]);
      if (!target) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }

      const newHash = hashPassword(newPassword);
      const nextTv = Number(target.token_version || 1) + 1;
      const now = new Date().toISOString();

      await dbRun(
        `UPDATE crm_users SET password_hash = ?, token_version = ?, updated_at = ? WHERE id = ?`,
        [newHash, nextTv, now, targetId]
      );

      // If admin changed their own password, keep current session valid
      if (target.id === req.user.id) {
        const secret = await getSessionSecret(dbGet, dbRun);
        const newToken = signToken(
          {
            uid: target.id,
            username: target.username,
            role: target.role,
            tv: nextTv,
            exp: Date.now() + SESSION_TTL_MS
          },
          secret
        );
        setSessionCookie(req, res, newToken);
      }

      triggerAuthBackup();
      res.json({ success: true, message: `Password reset for ${target.display_name}. Old sessions revoked.` });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.put('/api/auth/users/:id/status', requireAuth, requireAdmin, async (req, res) => {
    try {
      const targetId = req.params.id;
      const isActive = Boolean(req.body?.is_active);

      if (targetId === req.user.id && !isActive) {
        return res.status(400).json({ success: false, error: 'You cannot disable your own Admin account.' });
      }

      const target = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [targetId]);
      if (!target) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }

      const nextTv = Number(target.token_version || 1) + 1;
      const now = new Date().toISOString();
      await dbRun(
        `UPDATE crm_users SET is_active = ?, token_version = ?, updated_at = ? WHERE id = ?`,
        [isActive ? 1 : 0, nextTv, now, targetId]
      );

      triggerAuthBackup();
      const updated = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [targetId]);
      res.json({
        success: true,
        user: sanitizeUser(updated),
        message: isActive ? `${target.display_name} account enabled.` : `${target.display_name} account blocked & logged out.`
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/auth/users/:id/revoke', requireAuth, requireAdmin, async (req, res) => {
    try {
      const targetId = req.params.id;
      const target = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [targetId]);
      if (!target) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }

      const nextTv = Number(target.token_version || 1) + 1;
      const now = new Date().toISOString();
      await dbRun(
        `UPDATE crm_users SET token_version = ?, updated_at = ? WHERE id = ?`,
        [nextTv, now, targetId]
      );

      if (target.id === req.user.id) {
        clearSessionCookie(req, res);
      }

      triggerAuthBackup();
      res.json({ success: true, message: `All active sessions revoked for ${target.display_name}.` });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete('/api/auth/users/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
      const targetId = req.params.id;
      if (targetId === req.user.id || targetId === 'admin') {
        return res.status(400).json({ success: false, error: 'Cannot delete the Admin account.' });
      }
      const target = await dbGet(`SELECT * FROM crm_users WHERE id = ?`, [targetId]);
      if (!target) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }
      await dbRun(`DELETE FROM crm_users WHERE id = ?`, [targetId]);
      triggerAuthBackup();
      res.json({ success: true, message: `User ${target.username} deleted.` });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return { requireAuth, requireAdmin };
}

module.exports = {
  COOKIE_NAME,
  ensureAuthSchemaAndUsers,
  registerAuthRoutes,
  hashPassword,
  verifyPassword
};
