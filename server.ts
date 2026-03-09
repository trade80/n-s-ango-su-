import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";
import fs from "fs";

const db = new Database("database.db");

// Initialize database
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE,
    password TEXT,
    balance REAL DEFAULT 0,
    vip_level INTEGER DEFAULT 0,
    iban TEXT,
    iban_name TEXT,
    withdrawal_password TEXT,
    invite_code TEXT UNIQUE,
    invited_by TEXT,
    is_banned INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Migration: Ensure all columns exist in users table
const columns = [
  { name: 'iban', type: 'TEXT' },
  { name: 'iban_name', type: 'TEXT' },
  { name: 'withdrawal_password', type: 'TEXT' },
  { name: 'invite_code', type: 'TEXT UNIQUE' },
  { name: 'invited_by', type: 'TEXT' },
  { name: 'is_banned', type: 'INTEGER DEFAULT 0' }
];

columns.forEach(col => {
  try {
    db.prepare(`SELECT ${col.name} FROM users LIMIT 1`).get();
  } catch (e) {
    try {
      db.exec(`ALTER TABLE users ADD COLUMN ${col.name} ${col.type}`);
    } catch (err) {
      console.log(`Column ${col.name} already exists or error adding it.`);
    }
  }
});

db.exec(`
  CREATE TABLE IF NOT EXISTS deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    amount REAL,
    iban_index INTEGER,
    proof_url TEXT,
    status TEXT DEFAULT 'pending', -- pending, approved, rejected
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    amount REAL,
    status TEXT DEFAULT 'pending', -- pending, approved, rejected
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    spins_today INTEGER DEFAULT 0,
    last_task_date TEXT,
    completed BOOLEAN DEFAULT 0,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS ads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT, -- image, text
    content TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    title TEXT,
    message TEXT,
    is_read BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
`);

// Seed admin if not exists
const adminEmail = "asu06658@gmail.com";
const adminExists = db.prepare("SELECT id FROM users WHERE email = ?").get(adminEmail);
if (!adminExists) {
  db.prepare("INSERT INTO users (email, password, vip_level, invite_code) VALUES (?, ?, ?, ?)").run(
    adminEmail,
    "admin123", // In a real app, use hashing
    8,
    "ADMIN"
  );
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ limit: '10mb', extended: true }));

  const PORT = 3000;

  // Auth Routes
  app.post("/api/register", (req, res) => {
    const { email, password, inviteCode } = req.body;
    const myInviteCode = Math.random().toString(36).substring(2, 8).toUpperCase();
    try {
      const result = db.prepare("INSERT INTO users (email, password, invite_code, invited_by) VALUES (?, ?, ?, ?)").run(
        email,
        password,
        myInviteCode,
        inviteCode || null
      );
      res.json({ id: result.lastInsertRowid, email, vip_level: 0, balance: 0 });
    } catch (e) {
      res.status(400).json({ error: "Email already exists" });
    }
  });

  app.post("/api/login", (req, res) => {
    const { email, password } = req.body;
    const user = db.prepare("SELECT * FROM users WHERE email = ? AND password = ?").get(email, password) as any;
    if (user) {
      if (user.is_banned) {
        return res.status(403).json({ error: "Esta conta foi banida. Contacte o suporte." });
      }
      res.json(user);
    } else {
      res.status(401).json({ error: "Invalid credentials" });
    }
  });

  // User Data
  app.get("/api/user/:id", (req, res) => {
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
    res.json(user);
  });

  app.post("/api/user/:id/update-iban", (req, res) => {
    const { iban, iban_name, withdrawal_password } = req.body;
    db.prepare("UPDATE users SET iban = ?, iban_name = ?, withdrawal_password = ? WHERE id = ?").run(
      iban, iban_name, withdrawal_password, req.params.id
    );
    res.json({ success: true });
  });

  // Deposits
  app.post("/api/deposits", (req, res) => {
    const { user_id, amount, iban_index, proof_url } = req.body;
    db.prepare("INSERT INTO deposits (user_id, amount, iban_index, proof_url) VALUES (?, ?, ?, ?)").run(
      user_id, amount, iban_index, proof_url
    );
    res.json({ success: true });
  });

  app.get("/api/deposits/:user_id", (req, res) => {
    const deposits = db.prepare("SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC").all(req.params.user_id);
    res.json(deposits);
  });

  // Withdrawals
  app.post("/api/withdrawals", (req, res) => {
    const { user_id, amount } = req.body;
    try {
      const user = db.prepare("SELECT balance FROM users WHERE id = ?").get(user_id) as { balance: number };
      if (!user) return res.status(404).json({ error: "Usuário não encontrado" });
      if (user.balance < amount) return res.status(400).json({ error: "Saldo insuficiente" });

      db.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").run(amount, user_id);
      db.prepare("INSERT INTO withdrawals (user_id, amount) VALUES (?, ?)").run(user_id, amount);
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: "Erro interno no servidor" });
    }
  });

  app.get("/api/withdrawals/:user_id", (req, res) => {
    const withdrawals = db.prepare("SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC").all(req.params.user_id);
    res.json(withdrawals);
  });

  // Tasks
  app.get("/api/tasks/:user_id", (req, res) => {
    const today = new Date().toISOString().split('T')[0];
    let task = db.prepare("SELECT * FROM tasks WHERE user_id = ? AND last_task_date = ?").get(req.params.user_id, today);
    if (!task) {
      db.prepare("INSERT INTO tasks (user_id, last_task_date) VALUES (?, ?)").run(req.params.user_id, today);
      task = { user_id: req.params.user_id, spins_today: 0, last_task_date: today, completed: 0 };
    }
    res.json(task);
  });

  app.post("/api/tasks/spin", (req, res) => {
    const { user_id, reward } = req.body;
    const today = new Date().toISOString().split('T')[0];
    db.prepare("UPDATE tasks SET spins_today = spins_today + 1 WHERE user_id = ? AND last_task_date = ?").run(user_id, today);
    res.json({ success: true });
  });

  app.post("/api/tasks/complete", (req, res) => {
    const { user_id, reward } = req.body;
    const today = new Date().toISOString().split('T')[0];
    db.prepare("UPDATE tasks SET completed = 1 WHERE user_id = ? AND last_task_date = ?").run(user_id, today);
    db.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").run(reward, user_id);
    res.json({ success: true });
  });

  // Admin Routes
  app.get("/api/admin/users", (req, res) => {
    const users = db.prepare("SELECT * FROM users").all();
    res.json(users);
  });

  app.post("/api/admin/update-user", (req, res) => {
    const { id, balance, vip_level, password, withdrawal_password, iban, is_banned } = req.body;
    db.prepare(`
      UPDATE users 
      SET balance = ?, 
          vip_level = ?, 
          password = COALESCE(?, password), 
          withdrawal_password = COALESCE(?, withdrawal_password), 
          iban = COALESCE(?, iban),
          is_banned = ?
      WHERE id = ?
    `).run(balance, vip_level, password, withdrawal_password, iban, is_banned ? 1 : 0, id);
    res.json({ success: true });
  });

  app.post("/api/admin/delete-user", (req, res) => {
    const { id } = req.body;
    db.prepare("DELETE FROM users WHERE id = ?").run(id);
    res.json({ success: true });
  });

  app.get("/api/admin/deposits", (req, res) => {
    const deposits = db.prepare(`
      SELECT d.*, u.email 
      FROM deposits d 
      JOIN users u ON d.user_id = u.id 
      WHERE d.status = 'pending'
    `).all();
    res.json(deposits);
  });

  app.post("/api/admin/approve-deposit", (req, res) => {
    const { id, status } = req.body;
    const deposit = db.prepare("SELECT * FROM deposits WHERE id = ?").get(id) as { amount: number, user_id: number };
    if (status === 'approved') {
      db.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").run(deposit.amount, deposit.user_id);
    }
    db.prepare("UPDATE deposits SET status = ? WHERE id = ?").run(status, id);
    res.json({ success: true });
  });

  app.get("/api/admin/withdrawals", (req, res) => {
    const withdrawals = db.prepare(`
      SELECT w.*, u.email, u.iban, u.iban_name 
      FROM withdrawals w 
      JOIN users u ON w.user_id = u.id 
      WHERE w.status = 'pending'
    `).all();
    res.json(withdrawals);
  });

  app.post("/api/admin/approve-withdrawal", (req, res) => {
    const { id, status } = req.body;
    const withdrawal = db.prepare("SELECT * FROM withdrawals WHERE id = ?").get(id) as { amount: number, user_id: number };
    
    if (status === 'rejected') {
      db.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").run(withdrawal.amount, withdrawal.user_id);
    } else if (status === 'approved') {
      db.prepare("INSERT INTO notifications (user_id, title, message) VALUES (?, ?, ?)").run(
        withdrawal.user_id,
        "Salário Pago",
        `O seu saque de ${withdrawal.amount.toLocaleString()} Kz foi processado e pago com sucesso.`
      );
    }
    
    db.prepare("UPDATE withdrawals SET status = ? WHERE id = ?").run(status, id);
    res.json({ success: true });
  });

  app.get("/api/ads", (req, res) => {
    const ads = db.prepare("SELECT * FROM ads ORDER BY created_at DESC").all();
    res.json(ads);
  });

  app.post("/api/admin/ads", (req, res) => {
    const { type, content } = req.body;
    db.prepare("INSERT INTO ads (type, content) VALUES (?, ?)").run(type, content);
    res.json({ success: true });
  });

  app.get("/api/notifications/:user_id", (req, res) => {
    const notifications = db.prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC").all(req.params.user_id);
    res.json(notifications);
  });

  app.post("/api/notifications/read", (req, res) => {
    const { user_id } = req.body;
    db.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = ?").run(user_id);
    res.json({ success: true });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
