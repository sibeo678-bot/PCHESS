// Backend nhỏ: giữ token Turso và lưu tiến độ giải thế cờ
const json = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const stmt = (sql, ...args) => ({ type: "execute", stmt: { sql, args: args.map((value) => ({ type: "text", value })) } });

async function query(env, requests) {
  const base = env.TURSO_URL.trim().replace(/^libsql:/, "https:").replace(/\/$/, "");
  const res = await fetch(`${base}/v2/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.TURSO_TOKEN.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [...requests, { type: "close" }] }),
  });
  if (!res.ok) throw new Error(`Turso HTTP ${res.status}`);
  const { results } = await res.json();
  const failed = results.find((r) => r.type === "error");
  if (failed) throw new Error(failed.error.message);
  return results;
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/api/sync") return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return json({ error: "Chỉ nhận POST" }, 405);
    if (!env.TURSO_URL || !env.TURSO_TOKEN) return json({ error: "Chưa cài TURSO_URL / TURSO_TOKEN" }, 500);

    const body = await request.json().catch(() => null);
    const code = body?.code;
    const solved = body?.solved;
    const valid = typeof code === "string" && /^[a-z0-9]{16}$/.test(code) &&
      Array.isArray(solved) && solved.length <= 200 &&
      solved.every((id) => typeof id === "string" && /^[\w-]{1,60}$/.test(id));
    if (!valid) return json({ error: "Dữ liệu không hợp lệ" }, 400);

    try {
      const results = await query(env, [
        stmt("CREATE TABLE IF NOT EXISTS progress (code TEXT NOT NULL, puzzle TEXT NOT NULL, PRIMARY KEY (code, puzzle))"),
        ...solved.map((id) => stmt("INSERT OR IGNORE INTO progress (code, puzzle) VALUES (?, ?)", code, id)),
        stmt("SELECT puzzle FROM progress WHERE code = ?", code),
      ]);
      // Kết quả SELECT đứng ngay trước lệnh close
      const rows = results[results.length - 2].response.result.rows;
      return json({ solved: rows.map((row) => row[0].value) });
    } catch (e) {
      console.error(e.message);
      return json({ error: "Không kết nối được database" }, 502);
    }
  },
};
