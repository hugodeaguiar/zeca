import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000; // 1 dia
const SESSION_COOKIE_NAME = 'zeca_session';

// Inicializa o banco de dados SQLite
const db = new DatabaseSync('zeca.db');

// Ativa chaves estrangeiras
db.exec('PRAGMA foreign_keys = ON;');

// Criação de tabelas de acordo com o DER
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password TEXT
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    end_date TEXT,
    goal REAL NOT NULL,
    user_id INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    bank TEXT NOT NULL,
    price REAL NOT NULL,
    updated_price REAL NOT NULL,
    created_date TEXT NOT NULL,
    expiration_date TEXT,
    wallet_id INTEGER NOT NULL,
    FOREIGN KEY(wallet_id) REFERENCES wallets(id) ON DELETE CASCADE
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS wallet_shares (
    wallet_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (wallet_id, user_id),
    FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);');
db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());

// Middlewares
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
// CSRF defense in depth: bloqueia requisições cross-origin que alteram estado
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const originHost = new URL(origin).host;
    const requestHost = req.headers.host;
    if (!requestHost || originHost !== requestHost) {
      return res.status(403).json({ error: 'Origem da requisição não permitida.' });
    }
    return next();
  } catch {
    return res.status(403).json({ error: 'Origem da requisição inválida.' });
  }
});
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Helpers de Validação
function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isValidIsoDate(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(trimmed);
}

function parseOptionalDate(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, value: null };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!isValidIsoDate(trimmed)) return { ok: false, value: null };
  return { ok: true, value: trimmed };
}

function parseNonNegativeNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

// Helpers de Autorização
function hasWalletAccess(walletId, userId) {
  const wallet = db.prepare('SELECT id FROM wallets WHERE id = ? AND user_id = ?').get(walletId, userId);
  if (wallet) return true; // owner
  
  const share = db.prepare('SELECT wallet_id FROM wallet_shares WHERE wallet_id = ? AND user_id = ?').get(walletId, userId);
  return !!share; // shared member
}

function isWalletOwner(walletId, userId) {
  const wallet = db.prepare('SELECT id FROM wallets WHERE id = ? AND user_id = ?').get(walletId, userId);
  return !!wallet;
}

// Helpers de Sessão
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_LIFETIME_MS;

  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(hashToken(token), userId, now, expiresAt);

  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

function isHttpsRequest(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return req.secure || forwardedProto === 'https';
}

function setSessionCookie(req, res, token) {
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    maxAge: SESSION_LIFETIME_MS,
    path: '/'
  });
}

function clearSessionCookie(req, res) {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/'
  });
}

function getSessionCookie(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const rawValue = part.slice(eqIdx + 1).trim();
    try {
      return decodeURIComponent(rawValue) || null;
    } catch {
      return null;
    }
  }
  return null;
}

function lookupSession(token) {
  if (!token) return { status: 'missing' };

  const tokenHash = hashToken(token);
  const session = db.prepare(`
    SELECT s.token, s.expires_at, u.id, u.name, u.email
    FROM sessions s
    JOIN users u ON s.user_id = u.id
    WHERE s.token = ?
  `).get(tokenHash);

  if (!session) {
    return { status: 'invalid' };
  }

  if (session.expires_at <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(tokenHash);
    return { status: 'expired' };
  }

  return {
    status: 'valid',
    user: { id: session.id, name: session.name, email: session.email },
    session: { tokenHash: session.token, expiresAt: new Date(session.expires_at).toISOString() }
  };
}

// Middleware de Autenticação
function requireAuth(req, res, next) {
  const token = getSessionCookie(req.headers.cookie);

  try {
    const result = lookupSession(token);
    if (result.status === 'missing') {
      return res.status(401).json({ error: 'Não autorizado. Faça login para continuar.' });
    }
    if (result.status === 'invalid') {
      clearSessionCookie(req, res);
      return res.status(401).json({ error: 'Sessão inválida. Faça login novamente.' });
    }
    if (result.status === 'expired') {
      clearSessionCookie(req, res);
      return res.status(401).json({ error: 'Sessão expirada. Faça login novamente.' });
    }

    req.user = result.user;
    req.session = result.session;
    next();
  } catch (error) {
    console.error('Erro na autenticação:', error);
    return res.status(500).json({ error: 'Erro interno no servidor.' });
  }
}

// --- ROTAS DE AUTENTICAÇÃO ---

// Registrar Usuário
app.post('/api/auth/register', (req, res) => {
  const { name, email, password } = req.body || {};
  const trimmedName = getTrimmedString(name);
  const trimmedEmail = getTrimmedString(email);
  const trimmedPassword = getTrimmedString(password);

  if (!trimmedName) {
    return res.status(400).json({ error: 'O nome é obrigatório.' });
  }
  if (!trimmedEmail) {
    return res.status(400).json({ error: 'O e-mail é obrigatório.' });
  }
  if (!trimmedPassword) {
    return res.status(400).json({ error: 'A senha é obrigatória.' });
  }

  try {
    // Verifica se e-mail já existe
    const checkEmail = db.prepare('SELECT id FROM users WHERE email = ?').get(trimmedEmail);
    if (checkEmail) {
      return res.status(400).json({ error: 'Este e-mail já está cadastrado.' });
    }

    // Criptografa a senha
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(trimmedPassword, salt, 64).toString('hex');
    const hashedPassword = `${salt}:${hash}`;

    const stmt = db.prepare('INSERT INTO users (name, email, password) VALUES (?, ?, ?)');
    const result = stmt.run(trimmedName, trimmedEmail, hashedPassword);
    
    const userId = Number(result.lastInsertRowid);
    const session = createSession(userId);
    setSessionCookie(req, res, session.token);
    res.status(201).json({
      message: 'Usuário cadastrado com sucesso!',
      user: { id: userId, name: trimmedName, email: trimmedEmail },
      expiresAt: session.expiresAt
    });
  } catch (error) {
    console.error('Erro ao registrar usuário:', error);
    res.status(500).json({ error: 'Erro interno ao cadastrar usuário.' });
  }
});

// Login do Usuário
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const trimmedEmail = getTrimmedString(email);
  const trimmedPassword = getTrimmedString(password);

  if (!trimmedEmail) {
    return res.status(400).json({ error: 'O e-mail é obrigatório.' });
  }
  if (!trimmedPassword) {
    return res.status(400).json({ error: 'A senha é obrigatória.' });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(trimmedEmail);
    if (!user || !user.password) {
      return res.status(400).json({ error: 'E-mail ou senha inválidos.' });
    }

    if (user.password.includes(':') && user.password.split(':')[0].length === 32) {
      const [salt, key] = user.password.split(':');
      const hashedBuffer = crypto.scryptSync(trimmedPassword, salt, 64);
      const keyBuffer = Buffer.from(key, 'hex');
      
      const match = hashedBuffer.length === keyBuffer.length && crypto.timingSafeEqual(hashedBuffer, keyBuffer);
      if (!match) {
        return res.status(400).json({ error: 'E-mail ou senha inválidos.' });
      }
    } else {
      // Fallback para senhas não migradas (se houver alguma que escapou da migração)
      if (trimmedPassword !== user.password) {
        return res.status(400).json({ error: 'E-mail ou senha inválidos.' });
      }
    }

    const session = createSession(user.id);
    setSessionCookie(req, res, session.token);
    res.json({
      message: 'Login realizado com sucesso!',
      user: { id: user.id, name: user.name, email: user.email },
      expiresAt: session.expiresAt
    });
  } catch (error) {
    console.error('Erro no login:', error);
    res.status(500).json({ error: 'Erro interno ao fazer login.' });
  }
});

// Logout do Usuário
app.post('/api/auth/logout', (req, res) => {
  const token = getSessionCookie(req.headers.cookie);
  if (token) {
    try {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(hashToken(token));
    } catch (error) {
      console.error('Erro ao encerrar sessão:', error);
      return res.status(500).json({ error: 'Erro interno ao encerrar sessão.' });
    }
  }
  clearSessionCookie(req, res);
  res.json({ message: 'Logout realizado com sucesso!' });
});

// Verificar Sessão Atual (sem gerar 401 no console quando deslogado)
app.get('/api/auth/session', (req, res) => {
  const token = getSessionCookie(req.headers.cookie);
  try {
    const result = lookupSession(token);
    if (result.status !== 'valid') {
      if (result.status === 'invalid' || result.status === 'expired') {
        clearSessionCookie(req, res);
      }
      return res.json({ authenticated: false, user: null, expiresAt: null });
    }
    return res.json({
      authenticated: true,
      user: result.user,
      expiresAt: result.session.expiresAt
    });
  } catch (error) {
    console.error('Erro ao verificar sessão:', error);
    return res.status(500).json({ error: 'Erro interno no servidor.' });
  }
});

// Obter Dados do Usuário Logado
app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({
    user: { id: req.user.id, name: req.user.name, email: req.user.email },
    expiresAt: req.session.expiresAt
  });
});


// --- ROTAS DE CARTEIRAS (WALLETS) ---

// Obter todas as carteiras do usuário (próprias e compartilhadas)
app.get('/api/wallets', requireAuth, (req, res) => {
  try {
    const stmt = db.prepare(`
      SELECT w.*, 
             (w.user_id = ?) as is_owner,
             u.name as owner_name
      FROM wallets w
      JOIN users u ON w.user_id = u.id
      WHERE w.user_id = ? 
         OR w.id IN (SELECT wallet_id FROM wallet_shares WHERE user_id = ?)
      ORDER BY w.id DESC
    `);
    const wallets = stmt.all(req.user.id, req.user.id, req.user.id);
    res.json(wallets);
  } catch (error) {
    console.error('Erro ao listar carteiras:', error);
    res.status(500).json({ error: 'Erro ao listar carteiras.' });
  }
});

// Criar nova carteira
app.post('/api/wallets', requireAuth, (req, res) => {
  const { name, end_date, goal } = req.body || {};
  const trimmedName = getTrimmedString(name);
  const parsedGoal = parseNonNegativeNumber(goal);
  const parsedEndDate = parseOptionalDate(end_date);

  if (!trimmedName) {
    return res.status(400).json({ error: 'O nome da carteira é obrigatório.' });
  }
  if (parsedGoal === null) {
    return res.status(400).json({ error: 'A meta financeira deve ser um valor positivo.' });
  }
  if (!parsedEndDate.ok) {
    return res.status(400).json({ error: 'A data de prazo deve estar no formato AAAA-MM-DD.' });
  }

  try {
    const stmt = db.prepare('INSERT INTO wallets (name, end_date, goal, user_id) VALUES (?, ?, ?, ?)');
    const result = stmt.run(trimmedName, parsedEndDate.value, parsedGoal, req.user.id);
    
    const walletId = Number(result.lastInsertRowid);
    res.status(201).json({
      id: walletId,
      name: trimmedName,
      end_date: parsedEndDate.value,
      goal: parsedGoal,
      user_id: req.user.id,
      is_owner: 1
    });
  } catch (error) {
    console.error('Erro ao criar carteira:', error);
    res.status(500).json({ error: 'Erro ao criar carteira.' });
  }
});

// Editar carteira (apenas dono)
app.put('/api/wallets/:id', requireAuth, (req, res) => {
  const walletId = parseInt(req.params.id, 10);
  const { name, end_date, goal } = req.body || {};
  const trimmedName = getTrimmedString(name);
  const parsedGoal = parseNonNegativeNumber(goal);
  const parsedEndDate = parseOptionalDate(end_date);

  if (isNaN(walletId)) return res.status(400).json({ error: 'ID da carteira inválido.' });
  if (!trimmedName) return res.status(400).json({ error: 'O nome da carteira é obrigatório.' });
  if (parsedGoal === null) {
    return res.status(400).json({ error: 'A meta financeira deve ser um valor positivo.' });
  }
  if (!parsedEndDate.ok) {
    return res.status(400).json({ error: 'A data de prazo deve estar no formato AAAA-MM-DD.' });
  }

  try {
    if (!isWalletOwner(walletId, req.user.id)) {
      return res.status(403).json({ error: 'Apenas o dono da carteira pode realizar esta ação.' });
    }

    const stmt = db.prepare('UPDATE wallets SET name = ?, end_date = ?, goal = ? WHERE id = ?');
    stmt.run(trimmedName, parsedEndDate.value, parsedGoal, walletId);

    res.json({ id: walletId, name: trimmedName, end_date: parsedEndDate.value, goal: parsedGoal, user_id: req.user.id, is_owner: 1 });
  } catch (error) {
    console.error('Erro ao editar carteira:', error);
    res.status(500).json({ error: 'Erro ao editar carteira.' });
  }
});

// Excluir carteira (apenas dono)
app.delete('/api/wallets/:id', requireAuth, (req, res) => {
  const walletId = parseInt(req.params.id, 10);
  if (isNaN(walletId)) return res.status(400).json({ error: 'ID da carteira inválido.' });

  try {
    if (!isWalletOwner(walletId, req.user.id)) {
      return res.status(403).json({ error: 'Apenas o dono da carteira pode excluí-la.' });
    }

    const stmt = db.prepare('DELETE FROM wallets WHERE id = ?');
    stmt.run(walletId);

    res.json({ message: 'Carteira e todos os seus ativos associados foram removidos com sucesso!' });
  } catch (error) {
    console.error('Erro ao excluir carteira:', error);
    res.status(500).json({ error: 'Erro ao excluir carteira.' });
  }
});


// --- ROTAS DE COMPARTILHAMENTO DE CARTEIRAS ---

// Listar quem tem acesso à carteira
app.get('/api/wallets/:id/shares', requireAuth, (req, res) => {
  const walletId = parseInt(req.params.id, 10);
  if (isNaN(walletId)) return res.status(400).json({ error: 'ID da carteira inválido.' });

  try {
    if (!isWalletOwner(walletId, req.user.id)) {
      return res.status(403).json({ error: 'Acesso negado. Apenas o dono pode gerenciar compartilhamentos.' });
    }

    const stmt = db.prepare(`
      SELECT u.id, u.name, u.email 
      FROM users u
      JOIN wallet_shares ws ON u.id = ws.user_id
      WHERE ws.wallet_id = ?
    `);
    const shares = stmt.all(walletId);
    res.json(shares);
  } catch (error) {
    console.error('Erro ao listar compartilhamentos:', error);
    res.status(500).json({ error: 'Erro interno ao listar compartilhamentos.' });
  }
});

// Compartilhar carteira com um email
app.post('/api/wallets/:id/share', requireAuth, (req, res) => {
  const walletId = parseInt(req.params.id, 10);
  const { email } = req.body || {};
  const trimmedEmail = getTrimmedString(email);

  if (isNaN(walletId)) return res.status(400).json({ error: 'ID da carteira inválido.' });
  if (!trimmedEmail) return res.status(400).json({ error: 'O e-mail é obrigatório.' });

  try {
    if (!isWalletOwner(walletId, req.user.id)) {
      return res.status(403).json({ error: 'Acesso negado. Apenas o dono pode compartilhar a carteira.' });
    }

    // Busca usuário pelo e-mail
    const targetUser = db.prepare('SELECT id, name, email FROM users WHERE email = ?').get(trimmedEmail);
    if (!targetUser) {
      return res.status(404).json({ error: 'Nenhum usuário cadastrado com este e-mail.' });
    }
    if (targetUser.id === req.user.id) {
      return res.status(400).json({ error: 'Você não pode compartilhar a carteira consigo mesmo.' });
    }

    // Verifica se já está compartilhado
    const existing = db.prepare('SELECT user_id FROM wallet_shares WHERE wallet_id = ? AND user_id = ?').get(walletId, targetUser.id);
    if (existing) {
      return res.status(400).json({ error: 'Esta carteira já está compartilhada com este usuário.' });
    }

    const stmt = db.prepare('INSERT INTO wallet_shares (wallet_id, user_id) VALUES (?, ?)');
    stmt.run(walletId, targetUser.id);

    res.status(201).json({ message: 'Carteira compartilhada com sucesso!', user: targetUser });
  } catch (error) {
    console.error('Erro ao compartilhar carteira:', error);
    res.status(500).json({ error: 'Erro interno ao compartilhar carteira.' });
  }
});

// Remover compartilhamento
app.delete('/api/wallets/:id/share/:userId', requireAuth, (req, res) => {
  const walletId = parseInt(req.params.id, 10);
  const targetUserId = parseInt(req.params.userId, 10);

  if (isNaN(walletId) || isNaN(targetUserId)) return res.status(400).json({ error: 'IDs inválidos.' });

  try {
    if (!isWalletOwner(walletId, req.user.id)) {
      return res.status(403).json({ error: 'Acesso negado. Apenas o dono pode remover compartilhamentos.' });
    }

    const stmt = db.prepare('DELETE FROM wallet_shares WHERE wallet_id = ? AND user_id = ?');
    stmt.run(walletId, targetUserId);

    res.json({ message: 'Acesso revogado com sucesso.' });
  } catch (error) {
    console.error('Erro ao remover compartilhamento:', error);
    res.status(500).json({ error: 'Erro interno ao remover compartilhamento.' });
  }
});


// --- ROTAS DE ATIVOS (ASSETS) ---

// Obter ativos
app.get('/api/assets', requireAuth, (req, res) => {
  const walletId = req.query.wallet_id ? parseInt(req.query.wallet_id, 10) : null;

  try {
    if (walletId) {
      if (!hasWalletAccess(walletId, req.user.id)) {
        return res.status(403).json({ error: 'Acesso negado para esta carteira.' });
      }
      const stmt = db.prepare('SELECT * FROM assets WHERE wallet_id = ? ORDER BY id DESC');
      res.json(stmt.all(walletId));
    } else {
      const stmt = db.prepare(`
        SELECT a.* FROM assets a
        JOIN wallets w ON a.wallet_id = w.id
        WHERE w.user_id = ? 
           OR w.id IN (SELECT wallet_id FROM wallet_shares WHERE user_id = ?)
        ORDER BY a.id DESC
      `);
      res.json(stmt.all(req.user.id, req.user.id));
    }
  } catch (error) {
    console.error('Erro ao listar ativos:', error);
    res.status(500).json({ error: 'Erro ao listar ativos.' });
  }
});

// Criar novo ativo
app.post('/api/assets', requireAuth, (req, res) => {
  const { name, bank, price, updated_price, created_date, expiration_date, wallet_id } = req.body || {};
  const trimmedName = getTrimmedString(name);
  const trimmedBank = getTrimmedString(bank);
  const trimmedCreatedDate = getTrimmedString(created_date);
  const parsedPrice = parseNonNegativeNumber(price);
  const parsedUpdatedPrice = parseNonNegativeNumber(updated_price);
  const parsedExpirationDate = parseOptionalDate(expiration_date);
  const wId = parseInt(wallet_id, 10);

  if (!trimmedName) return res.status(400).json({ error: 'O nome do ativo é obrigatório.' });
  if (!trimmedBank) return res.status(400).json({ error: 'O banco emissor/custodiante é obrigatório.' });
  if (parsedPrice === null) return res.status(400).json({ error: 'Preço inicial inválido.' });
  if (parsedUpdatedPrice === null) return res.status(400).json({ error: 'Preço atualizado inválido.' });
  if (!isValidIsoDate(trimmedCreatedDate)) return res.status(400).json({ error: 'A data de criação deve estar no formato AAAA-MM-DD.' });
  if (!parsedExpirationDate.ok) return res.status(400).json({ error: 'A data de vencimento deve estar no formato AAAA-MM-DD.' });
  if (isNaN(wId)) return res.status(400).json({ error: 'ID de carteira inválido.' });

  try {
    if (!hasWalletAccess(wId, req.user.id)) {
      return res.status(403).json({ error: 'Acesso negado para esta carteira.' });
    }

    const stmt = db.prepare(`
      INSERT INTO assets (name, bank, price, updated_price, created_date, expiration_date, wallet_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(trimmedName, trimmedBank, parsedPrice, parsedUpdatedPrice, trimmedCreatedDate, parsedExpirationDate.value, wId);

    res.status(201).json({
      id: Number(result.lastInsertRowid),
      name: trimmedName,
      bank: trimmedBank,
      price: parsedPrice,
      updated_price: parsedUpdatedPrice,
      created_date: trimmedCreatedDate,
      expiration_date: parsedExpirationDate.value,
      wallet_id: wId
    });
  } catch (error) {
    console.error('Erro ao criar ativo:', error);
    res.status(500).json({ error: 'Erro ao criar ativo.' });
  }
});

// Editar ativo
app.put('/api/assets/:id', requireAuth, (req, res) => {
  const assetId = parseInt(req.params.id, 10);
  const { name, bank, price, updated_price, created_date, expiration_date } = req.body || {};
  const trimmedName = getTrimmedString(name);
  const trimmedBank = getTrimmedString(bank);
  const trimmedCreatedDate = getTrimmedString(created_date);
  const parsedPrice = parseNonNegativeNumber(price);
  const parsedUpdatedPrice = parseNonNegativeNumber(updated_price);
  const parsedExpirationDate = parseOptionalDate(expiration_date);

  if (isNaN(assetId)) return res.status(400).json({ error: 'ID de ativo inválido.' });
  if (!trimmedName) return res.status(400).json({ error: 'O nome do ativo é obrigatório.' });
  if (!trimmedBank) return res.status(400).json({ error: 'O banco emissor/custodiante é obrigatório.' });
  if (parsedPrice === null) return res.status(400).json({ error: 'Preço inicial inválido.' });
  if (parsedUpdatedPrice === null) return res.status(400).json({ error: 'Preço atualizado inválido.' });
  if (!isValidIsoDate(trimmedCreatedDate)) return res.status(400).json({ error: 'A data de criação deve estar no formato AAAA-MM-DD.' });
  if (!parsedExpirationDate.ok) return res.status(400).json({ error: 'A data de vencimento deve estar no formato AAAA-MM-DD.' });

  try {
    const asset = db.prepare('SELECT wallet_id FROM assets WHERE id = ?').get(assetId);
    if (!asset || !hasWalletAccess(asset.wallet_id, req.user.id)) {
      return res.status(404).json({ error: 'Ativo não encontrado ou permissão negada.' });
    }

    const stmt = db.prepare(`
      UPDATE assets 
      SET name = ?, bank = ?, price = ?, updated_price = ?, created_date = ?, expiration_date = ?
      WHERE id = ?
    `);
    stmt.run(trimmedName, trimmedBank, parsedPrice, parsedUpdatedPrice, trimmedCreatedDate, parsedExpirationDate.value, assetId);

    res.json({
      id: assetId, name: trimmedName, bank: trimmedBank, price: parsedPrice, updated_price: parsedUpdatedPrice,
      created_date: trimmedCreatedDate, expiration_date: parsedExpirationDate.value, wallet_id: asset.wallet_id
    });
  } catch (error) {
    console.error('Erro ao editar ativo:', error);
    res.status(500).json({ error: 'Erro ao editar ativo.' });
  }
});

// Excluir ativo
app.delete('/api/assets/:id', requireAuth, (req, res) => {
  const assetId = parseInt(req.params.id, 10);
  if (isNaN(assetId)) return res.status(400).json({ error: 'ID de ativo inválido.' });

  try {
    const asset = db.prepare('SELECT wallet_id FROM assets WHERE id = ?').get(assetId);
    if (!asset || !hasWalletAccess(asset.wallet_id, req.user.id)) {
      return res.status(404).json({ error: 'Ativo não encontrado ou permissão negada.' });
    }

    const stmt = db.prepare('DELETE FROM assets WHERE id = ?');
    stmt.run(assetId);

    res.json({ message: 'Ativo removido com sucesso!' });
  } catch (error) {
    console.error('Erro ao excluir ativo:', error);
    res.status(500).json({ error: 'Erro ao excluir ativo.' });
  }
});


// Rota raiz explícita
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Rotas não encontradas (API ou frontend) → 404
app.use((req, res) => {
  const isApiRoute = req.originalUrl.startsWith('/api/');
  if (isApiRoute) {
    return res.status(404).json({ error: `Rota não encontrada: ${req.method} ${req.originalUrl}` });
  }
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'), (err) => {
    if (err) {
      res.status(404).send('<h1>404 – Página não encontrada</h1>');
    }
  });
});

// Inicia o servidor
app.listen(PORT,'127.0.0.1', () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
});
