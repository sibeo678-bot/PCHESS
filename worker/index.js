// Backend: tài khoản + tiến độ, lưu trên Cloudflare D1
const DAY = 86400;
const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
const stmt = (sql, ...args) => ({ sql, args });
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS user_progress (user_id INTEGER NOT NULL, puzzle TEXT NOT NULL, PRIMARY KEY (user_id, puzzle))",
  "CREATE TABLE IF NOT EXISTS hits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset INTEGER NOT NULL)",
];

// Chạy các câu lệnh trên D1, trả về danh sách hàng của từng câu
async function query(env, ...statements) {
  const results = await env.DB.batch(statements.map((q) => env.DB.prepare(q.sql).bind(...q.args)));
  return results.map((r) => r.results.map((row) => Object.values(row)));
}

// Giới hạn số lần thử trong một khoảng thời gian
async function tooMany(env, key, max, seconds) {
  const now = Math.floor(Date.now() / 1000);
  const [rows] = await query(env, stmt(
    "INSERT INTO hits (k, n, reset) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN reset < ? THEN 1 ELSE n + 1 END, reset = CASE WHEN reset < ? THEN excluded.reset ELSE reset END RETURNING n",
    key, now + seconds, now, now));
  return Number(rows[0][0]) > max;
}

const cookie = (value, age) => ({ "Set-Cookie": `session=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}` });

async function startSession(env, userId, username) {
  const token = random();
  const now = Math.floor(Date.now() / 1000);
  await query(env,
    stmt("DELETE FROM sessions WHERE expires < ?", now),
    stmt("INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)", await sha256(token), userId, now + 30 * DAY));
  return json({ username }, 200, cookie(token, 30 * DAY));
}

async function handle(request, env, path) {
  await query(env, ...SCHEMA.map((sql) => stmt(sql)));
  const body = await request.json().catch(() => ({}));
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const token = /(?:^|; )session=([a-f0-9]{64})/.exec(request.headers.get("Cookie") || "")?.[1];

  if (path === "/api/register" || path === "/api/login") {
    const { username, key } = body || {};
    // key là mật khẩu đã được trình duyệt băm PBKDF2, không phải mật khẩu gốc
    if (!/^[a-z0-9_]{3,20}$/.test(username) || !/^[a-f0-9]{64}$/.test(key))
      return json({ error: "Dữ liệu không hợp lệ" }, 400);

    if (path === "/api/register") {
      if (await tooMany(env, `reg:${ip}`, 5, 3600)) return json({ error: "Đăng ký quá nhiều, thử lại sau" }, 429);
      const salt = random();
      const [rows] = await query(env, stmt("INSERT OR IGNORE INTO users (username, salt, hash) VALUES (?, ?, ?) RETURNING id",
        username, salt, await sha256(salt + key)));
      if (!rows.length) return json({ error: "Tên này đã có người dùng" }, 409);
      return startSession(env, Number(rows[0][0]), username);
    }

    if (await tooMany(env, `ip:${ip}`, 30, 900) || await tooMany(env, `user:${username}`, 10, 900))
      return json({ error: "Thử sai quá nhiều, đợi 15 phút" }, 429);
    const [rows] = await query(env, stmt("SELECT id, salt, hash FROM users WHERE username = ?", username));
    const user = rows[0];
    if (!user || (await sha256(user[1] + key)) !== user[2]) return json({ error: "Sai tên hoặc mật khẩu" }, 401);
    await query(env, stmt("DELETE FROM hits WHERE k = ?", `user:${username}`));
    return startSession(env, Number(user[0]), username);
  }

  if (path === "/api/logout") {
    if (token) await query(env, stmt("DELETE FROM sessions WHERE token = ?", await sha256(token)));
    return json({ ok: true }, 200, cookie("", 0));
  }

  if (path !== "/api/sync" && !path.startsWith("/api/admin/")) return json({ error: "Không tìm thấy" }, 404);
  if (!token) return json({ error: "Chưa đăng nhập" }, 401);
  const [found] = await query(env, stmt(
    "SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id WHERE token = ? AND expires > ?",
    await sha256(token), Math.floor(Date.now() / 1000)));
  if (!found.length) return json({ error: "Phiên đã hết hạn" }, 401);
  const userId = Number(found[0][0]);

  if (path.startsWith("/api/admin/")) {
    // Chỉ đúng tài khoản ghi trong ADMIN_USER mới được vào
    if (!env.ADMIN_USER || found[0][1] !== env.ADMIN_USER) return json({ error: "Bạn không phải admin" }, 403);
    if (path === "/api/admin/users") {
      const [rows] = await query(env, stmt(
        "SELECT users.username, COUNT(user_progress.puzzle) FROM users LEFT JOIN user_progress ON user_progress.user_id = users.id GROUP BY users.id ORDER BY users.id DESC"));
      return json({ admin: env.ADMIN_USER, users: rows.map(([username, solved]) => ({ username, solved })) });
    }
    if (path === "/api/admin/delete") {
      const name = body?.username;
      if (typeof name !== "string" || name === env.ADMIN_USER) return json({ error: "Không xóa được tài khoản này" }, 400);
      const target = "(SELECT id FROM users WHERE username = ?)";
      await query(env,
        stmt(`DELETE FROM sessions WHERE user_id = ${target}`, name),
        stmt(`DELETE FROM user_progress WHERE user_id = ${target}`, name),
        stmt("DELETE FROM users WHERE username = ?", name));
      return json({ ok: true });
    }
    return json({ error: "Không tìm thấy" }, 404);
  }
  const solved = Array.isArray(body?.solved) ? body.solved : [];
  if (solved.length > 500 || !solved.every((id) => typeof id === "string" && /^[\w-]{1,60}$/.test(id)))
    return json({ error: "Dữ liệu không hợp lệ" }, 400);
  const results = await query(env,
    // Gộp mọi bài vào một truy vấn để không vượt giới hạn của D1
    stmt("INSERT OR IGNORE INTO user_progress (user_id, puzzle) SELECT ?, value FROM json_each(?)", userId, JSON.stringify(solved)),
    stmt("SELECT puzzle FROM user_progress WHERE user_id = ?", userId));
  return json({ username: found[0][1], solved: results.at(-1).map((row) => row[0]) });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return json({ error: "Chỉ nhận POST" }, 405);
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "Không được phép" }, 403);
    if (!env.DB) return json({ error: "Chưa có database D1 (kiểm tra wrangler.jsonc)" }, 500);
    try {
      return await handle(request, env, url.pathname);
    } catch (e) {
      console.error(e.message);
      return json({ error: "Không kết nối được database" }, 502);
    }
  },
};
