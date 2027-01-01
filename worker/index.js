// Backend: tài khoản + tiến độ, lưu trên Turso
const DAY = 86400;
const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
const arg = (v) => (typeof v === "number" ? { type: "integer", value: String(v) } : { type: "text", value: v });
const stmt = (sql, ...args) => ({ type: "execute", stmt: { sql, args: args.map(arg) } });
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS user_progress (user_id INTEGER NOT NULL, puzzle TEXT NOT NULL, PRIMARY KEY (user_id, puzzle))",
  "CREATE TABLE IF NOT EXISTS hits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset INTEGER NOT NULL)",
];

// Chạy các câu lệnh, trả về danh sách hàng của từng câu
async function query(env, ...statements) {
  const base = env.TURSO_URL.trim().replace(/^libsql:/, "https:").replace(/\/$/, "");
  const res = await fetch(`${base}/v2/pipeline`, {
    method: "POST",
    signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${env.TURSO_TOKEN.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [...statements, { type: "close" }] }),
  });
  if (!res.ok) throw new Error(`Turso HTTP ${res.status}`);
  const { results } = await res.json();
  const failed = results.find((r) => r.type === "error");
  if (failed) throw new Error(failed.error.message);
  return results.slice(0, -1).map((r) => r.response.result.rows.map((row) => row.map((c) => c.value)));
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

  if (path !== "/api/sync") return json({ error: "Không tìm thấy" }, 404);
  if (!token) return json({ error: "Chưa đăng nhập" }, 401);
  const [found] = await query(env, stmt(
    "SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id WHERE token = ? AND expires > ?",
    await sha256(token), Math.floor(Date.now() / 1000)));
  if (!found.length) return json({ error: "Phiên đã hết hạn" }, 401);
  const userId = Number(found[0][0]);
  const solved = Array.isArray(body?.solved) ? body.solved : [];
  if (solved.length > 200 || !solved.every((id) => typeof id === "string" && /^[\w-]{1,60}$/.test(id)))
    return json({ error: "Dữ liệu không hợp lệ" }, 400);
  const results = await query(env,
    ...solved.map((id) => stmt("INSERT OR IGNORE INTO user_progress (user_id, puzzle) VALUES (?, ?)", userId, id)),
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
    const missing = ["TURSO_URL", "TURSO_TOKEN"].filter((name) => !env[name]);
    if (missing.length) {
      // Chỉ liệt kê TÊN biến để phát hiện gõ sai, không bao giờ trả về giá trị
      const names = Object.keys(env).filter((n) => /turso/i.test(n));
      return json({ error: `Chưa cài ${missing.join(", ")}. Biến đang thấy: ${names.map((n) => `"${n}"`).join(", ") || "không có"}` }, 500);
    }
    try {
      return await handle(request, env, url.pathname);
    } catch (e) {
      console.error(e.message);
      return json({ error: "Không kết nối được database" }, 502);
    }
  },
};
