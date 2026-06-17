import jwt from 'jsonwebtoken';

// In production set JWT_SECRET via env. Falls back to a dev secret.
const SECRET = process.env.JWT_SECRET || 'dev-telegram-clone-secret-change-me';
const EXPIRES = '30d';

export function signToken(userId) {
  return jwt.sign({ uid: userId }, SECRET, { expiresIn: EXPIRES });
}

export function verifyToken(token) {
  try {
    return jwt.verify(token, SECRET).uid;
  } catch {
    return null;
  }
}

// Express middleware: pulls a Bearer token and attaches req.userId.
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const userId = token && verifyToken(token);
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  req.userId = userId;
  next();
}
