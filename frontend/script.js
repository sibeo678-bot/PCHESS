"use strict";
const STORAGE_KEY = "chessLearn.solved";
const FILES = "abcdefgh";
const VALUES = { p: 1, n: 3, b: 3.2, r: 5, q: 9, k: 0 };
const LEVELS = { easy: { skill: 0, depth: 1 }, medium: { skill: 6, depth: 5 }, hard: { skill: 15, depth: 12 } };
const $ = (id) => document.getElementById(id);
const settings = { mode: "puzzle", level: "easy", side: "w" };
let puzzles = [], index = 0, game = new Chess(), step = 0;
let selected = null, lastMove = null, locked = true, finished = false;
let token = 0; // đổi mỗi ván để bỏ qua các nước trả lời cũ
let engine = null, engineBusy = false, engineBroken = false;
let solved = loadProgress();
let inPuzzle = false; // false = đang xem bản đồ
let lessons = [], lessonIndex = 0, extended = false;
// Biên bản tạm của ván đang đấu với bot, chỉ nằm trong bộ nhớ
let history = [];   // [{ san, from, to, fen }]
let viewIndex = -1; // -1 là thế đầu ván
const isReviewing = () => settings.mode === "bot" && viewIndex < history.length - 1;

function loadProgress() {
  try { const d = JSON.parse(localStorage.getItem(STORAGE_KEY)); return new Set(Array.isArray(d) ? d : []); }
  catch (e) { return new Set(); }
}
function saveProgress() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...solved])); } catch (e) { console.warn(e); }
}
// ---- Tài khoản và đồng bộ tiến độ ----
let user = null;
const OWNER = "chessLearn.owner"; // tiến độ trên máy này đang thuộc tài khoản nào
const getOwner = () => { try { return localStorage.getItem(OWNER); } catch (e) { return null; } };
const setOwner = (name) => { try { name ? localStorage.setItem(OWNER, name) : localStorage.removeItem(OWNER); } catch (e) { console.warn(e); } };
const post = (url, data) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), signal: AbortSignal.timeout(10000) });

// Băm mật khẩu ngay trên trình duyệt, mật khẩu gốc không được gửi đi
async function deriveKey(username, password) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: enc.encode(`chess-learn:${username}`), iterations: 310000 }, base, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function showUser(name) {
  user = name;
  $("authForm").hidden = !!name;
  $("userBox").hidden = !name;
  $("userName").textContent = name || "";
  // Chưa đăng nhập: hiện bảng giữa màn hình và khóa toàn bộ phía sau
  $("authGate").hidden = !!name;
  document.querySelector(".sidebar").inert = !name;
  document.querySelector("main").inert = !name;
  (name ? $("userCard") : $("gateBox")).appendChild($("syncState"));
}

// Trả về true nếu đã lưu được lên database
async function syncProgress(send = [...solved]) {
  try {
    const res = await post("/api/sync", { solved: send });
    if (res.status === 401) { showUser(null); $("syncState").textContent = "Đăng nhập hoặc đăng ký để bắt đầu chơi."; return false; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const owner = getOwner();
    // Tiến độ của tài khoản khác thì bỏ, không gộp nhầm
    if (owner && owner !== data.username) { solved = new Set(); }
    setOwner(data.username);
    data.solved.forEach((id) => solved.add(id));
    saveProgress();
    updateProgress();
    showUser(data.username);
    if (settings.mode === "puzzle" && !inPuzzle && puzzles.length) renderMap();
    $("syncState").textContent = "✓ Đã đồng bộ";
    return true;
  } catch (e) {
    $("syncState").textContent = "Chưa đồng bộ được, tiến độ vẫn lưu trên máy này.";
    return false;
  }
}

// Khi mở trang: hỏi phiên trước, chỉ gửi tiến độ nếu đúng chủ
async function loadSession() {
  if (await syncProgress([])) await syncProgress();
  else if (!user) showUser(null);
}

async function submitAuth(event) {
  event.preventDefault();
  const action = event.submitter?.value || "login";
  const username = $("username").value.trim().toLowerCase();
  const password = $("password").value;
  if (!/^[a-z0-9_]{3,20}$/.test(username)) { $("syncState").textContent = "Tên gồm 3–20 chữ không dấu, số hoặc _"; return; }
  if (password.length < 8) { $("syncState").textContent = "Mật khẩu cần ít nhất 8 ký tự."; return; }
  const buttons = $("authForm").querySelectorAll("button");
  buttons.forEach((b) => { b.disabled = true; });
  $("syncState").textContent = "Đang xử lý...";
  try {
    const res = await post(`/api/${action}`, { username, key: await deriveKey(username, password) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    $("password").value = "";
    if (getOwner() && getOwner() !== data.username) { solved = new Set(); saveProgress(); setOwner(null); }
    await syncProgress();
    if (settings.mode !== "bot") start();
  } catch (e) {
    $("syncState").textContent = e instanceof SyntaxError || e instanceof TypeError ? "Không kết nối được máy chủ." : e.message;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

async function logout() {
  if (!(await syncProgress())) return; // chưa lưu được thì không xóa dữ liệu trên máy
  try { if (!(await post("/api/logout", {})).ok) throw new Error(); }
  catch (e) { $("syncState").textContent = "Chưa đăng xuất được, thử lại."; return; }
  solved = new Set();
  saveProgress();
  setOwner(null);
  showUser(null);
  updateProgress();
  $("syncState").textContent = "Đã đăng xuất.";
  if (settings.mode === "puzzle") start();
}

function setStatus(text, type = "") { $("status").textContent = text; $("status").className = type; }
const pieceSvg = (p) => `<svg class="piece" viewBox="0 0 40 40"><use href="#${p.color}${p.type}"/></svg>`;

function updateProgress() {
  $("solvedCount").textContent = puzzles.filter((p) => solved.has(p.id)).length;
  $("totalCount").textContent = puzzles.length;
  [...$("lessonSelect").options].forEach((o, i) => {
    o.textContent = `${solved.has(lessons[i].id) ? "✓ " : ""}${lessons[i].title}`;
  });
  [...$("puzzleSelect").options].forEach((o, i) => {
    o.textContent = `${solved.has(puzzles[i].id) ? "✓ " : ""}${i + 1}. ${puzzles[i].title}`;
  });
}

function start() {
  closeCelebration();
  token++;
  cancelEngine();
  resetMatchSession();
  const bot = settings.mode === "bot";
  const learning = settings.mode === "lesson";
  $("lessonBox").hidden = !learning;
  const onMap = settings.mode === "puzzle" && !inPuzzle;
  $("puzzleMap").hidden = !onMap;
  $("board").hidden = onMap;
  $("hintBtn").hidden = $("resetBtn").hidden = onMap;
  $("tutor").hidden = !learning;
  $("status").hidden = learning;
  const puzzle = puzzles[index];
  if (!bot && !puzzle) return;
  if (learning) return startLesson();
  game = bot ? new Chess() : new Chess(puzzle.fen);
  step = 0; selected = null; lastMove = null; locked = false; finished = false;
  $("botBox").hidden = !bot;
  $("puzzleBox").hidden = bot;
  $("nextBtn").hidden = bot;
  $("resetBtn").textContent = bot ? "＋ Ván mới" : "↺ Làm lại";
  $("matchPanel").hidden = !bot;
  document.querySelector("main").classList.toggle("with-sheet", bot);
  $("hint").hidden = true;
  $("promotion").hidden = true;
  document.querySelectorAll(".seg[id]").forEach((seg) =>
    [...seg.children].forEach((b) => b.classList.toggle("on", b.dataset.v === settings[seg.id])));
  $("title").textContent = bot ? "Đánh với bot" : puzzle.title;
  $("description").textContent = bot ? "Đổi độ khó hoặc phe sẽ bắt đầu ván mới." : puzzle.description;
  if (!bot) {
    $("puzzleSelect").value = String(index);
    $("nextBtn").disabled = !solved.has(puzzle.id);
    $("nextBtn").hidden = false;
  }
  setStatus("Đến lượt bạn.");
  render();
  if (bot && settings.side === "b") botTurn();
  if (onMap) {
    locked = true;
    $("nextBtn").hidden = true;
    $("title").textContent = "Bản đồ thế cờ";
    $("description").textContent = "8 chặng, mỗi chặng 20 thế cờ. Giải xong nút trước để mở nút sau.";
    setStatus("");
    renderMap();
  }
}

// [màu nền cỏ, biểu tượng, cảnh vật]
const THEMES = [["#3f8f3a","chest",["pine","shroom","chest"]],["#6b4a9c","banner",["crystal","bush","banner"]],["#5d7184","tower",["tower","rock","banner"]],["#2f7a45","pine",["pine","bush","shroom"]],["#b98a45","cactus",["cactus","rock","tent"]],["#2b7f9e","boat",["palm","rock","boat"]],["#8d5560","tent",["pine","tent","rock"]],["#37406f","crystal",["tower","crystal","shroom"]]];
// Đổ màu chuyển sắc và hiệu ứng bóng khối dùng chung
const grad = (id, a, b) => `<linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
const DEFS = `<svg width="0" height="0" style="position:absolute">${grad("g-done", "#c9f57e", "#4f9d2b")}${grad("g-open", "#fff0b8", "#e0a64e")}${grad("g-locked", "#e6bd7c", "#a87238")}
</svg>`;
// Số "ngẫu nhiên" cố định theo chặng và vị trí, để cảnh không nhảy mỗi lần vẽ lại
const rnd = (seed) => { const x = Math.sin(seed * 127.1) * 43758.5453; return x - Math.floor(x); };
const shadow = '<ellipse cx="50" cy="90" rx="34" ry="9" fill="#0004"/>';
const ART = {
  pine: '<path d="M43 72h14v18q-7 4-14 0z" fill="#8a5530" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 40 85 76Q68 84 50 78Q32 86 15 76z" fill="#2f7d46" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 22 78 56Q64 62 50 58Q36 64 22 56z" fill="#3c9955" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 5 70 36Q60 41 50 37Q40 42 30 36z" fill="#55b565" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 9 34 35l10 2zM47 27 27 54l13 2z" fill="#ffffff55"/><path d="M58 70l12 3M56 50l9 3" fill="none" stroke="#2a1a10" stroke-width="2.5" stroke-linecap="round"/>',
  bush: '<path d="M12 86Q0 66 20 60Q14 40 36 42Q42 22 62 34Q86 30 82 56Q100 62 90 86Q50 94 12 86z" fill="#4c9e3f" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M62 40Q86 36 80 58Q96 66 88 84L54 88Q78 70 62 40z" fill="#2f7530"/><path d="M24 58Q24 46 36 48Q40 34 54 36Q40 44 40 54z" fill="#a5e06a"/><path d="M30 74q6-6 12 0M54 66q6-6 12 0" fill="none" stroke="#2a1a10" stroke-width="2.5" stroke-linecap="round"/>',
  shroom: '<path d="M39 52q-2 24-6 36q17 7 34 0q-4-12-6-36z" fill="#f6e8c8" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M9 55Q14 14 50 14Q86 14 91 55Q70 66 50 62Q28 66 9 55z" fill="#d64a3a" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M64 19Q86 30 87 53L68 59Q78 38 64 19z" fill="#a82f2a"/><path d="M26 36q8-8 13 0q-4 10-13 0zM52 25q12-3 11 7q-9 7-11-7zM66 45q8-5 11 3q-6 7-11-3z" fill="#fff6e4" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M52 70v10" fill="none" stroke="#c9ad82" stroke-width="2.5" stroke-linecap="round"/>',
  rock: '<path d="M8 86 18 58 38 38 62 42 74 58 92 68 94 86Q50 94 8 86z" fill="#98a1ab" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M18 58 38 38 62 42 46 56 26 62z" fill="#c9d0d8"/><path d="M74 58 92 68 94 86 62 89 68 70z" fill="#6f7884"/><path d="M46 56l8 16-6 14M26 62l4 12" fill="none" stroke="#2a1a10" stroke-width="2.5" stroke-linecap="round"/>',
  chest: '<path d="M16 52h68v36H16z" fill="#9a5a28" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M16 52Q18 24 50 24Q82 24 84 52z" fill="#bd7532" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M66 52h18v36H66z" fill="#00000033"/><path d="M27 30h9v58h-9zM64 30h9v58h-9z" fill="#e9b63c" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M42 46h16v20H42z" fill="#ffd75e" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 54v5" fill="none" stroke="#2a1a10" stroke-width="4" stroke-linecap="round"/>',
  crystal: '<path d="M12 78 16 42 30 24 44 46 42 82z" fill="#5cc9dd" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M38 84 40 30 60 8 78 34 70 86z" fill="#b57be8" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M66 86 72 54 84 46 92 62 86 84z" fill="#5cc9dd" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M60 8 62 84 40 82 40 30z" fill="#ffffff40"/><path d="M30 24 30 78 44 46z" fill="#00000028"/><path d="M6 82Q50 70 94 82Q50 96 6 82z" fill="#6d6470" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>',
  banner: '<path d="M26 10v80" fill="none" stroke="#6b4423" stroke-width="6" stroke-linecap="round"/><path d="M29 14Q52 6 60 18Q70 28 88 22L76 40 88 58Q68 66 58 54Q48 44 29 52z" fill="#e5a828" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M60 18Q70 28 88 22L76 40 88 58Q72 63 62 56z" fill="#b87c14"/><path d="M48 24l4 8 8 2-7 5 1 9-7-5-8 3 3-9-5-6h8z" fill="#fff0b0" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M20 8q6-8 12 0q-6 8-12 0z" fill="#ffd75e" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>',
  tower: '<path d="M27 38h46v52H27z" fill="#c3c7ce" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M20 18h13v9h10v-9h14v9h10v-9h13v22H20z" fill="#d5d9df" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M58 40h15v50H58z" fill="#0000002b"/><path d="M41 90V68q9-14 18 0v22z" fill="#6b4a30" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M44 47h12v12H44z" fill="#3b4252" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M31 55h8M31 78h6M64 72h6M33 66h5" fill="none" stroke="#7b818c" stroke-width="2.5" stroke-linecap="round"/>',
  cactus: '<path d="M41 88V22q9-14 18 0v66z" fill="#43a05a" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M41 62H24q-9-2-9-12V38q6-8 12 0v12h14zM59 52h14V32q6-8 12 0v18q0 12-12 14H59z" fill="#43a05a" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M52 14q7 2 7 10v64h-7z" fill="#2b7a43"/><path d="M47 30v6M47 48v6M47 68v6" fill="none" stroke="#d8f3c4" stroke-width="2.5" stroke-linecap="round"/><path d="M44 12q6-10 12 0q-6 6-12 0z" fill="#f06a8b" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>',
  tent: '<path d="M6 86 50 22 94 86z" fill="#e0703a" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 22 94 86H66z" fill="#a9451f"/><path d="M50 40 32 86h36z" fill="#4a2413" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 40 36 86 22 86z" fill="#f29a5c" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M50 22V8" fill="none" stroke="#2a1a10" stroke-width="2.5" stroke-linecap="round"/><path d="M50 8h18l-6 7 6 7H50z" fill="#5cc9dd" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>',
  palm: '<path d="M45 90Q40 60 52 38l10 3Q50 64 59 90z" fill="#a8743f" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M46 76h11M46 64h10M49 52h9" fill="none" stroke="#2a1a10" stroke-width="2.5" stroke-linecap="round"/><path d="M57 38Q40 16 8 32Q28 30 36 40Q22 44 18 58Q36 40 57 42Q78 40 88 60Q88 44 74 38Q86 30 96 34Q76 14 58 32Q62 12 40 8Q54 20 57 38z" fill="#3da455" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M57 38Q76 18 92 31Q76 26 64 40z" fill="#8fdc72"/><path d="M50 40q8-6 10 4q-6 8-10-4zM62 40q8-4 8 5q-7 7-8-5z" fill="#8a5530" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>',
  boat: '<path d="M48 8v60" fill="none" stroke="#6b4423" stroke-width="5" stroke-linecap="round"/><path d="M52 12Q82 30 88 58L52 58z" fill="#fff4dc" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M44 22 20 58h24z" fill="#e8d9b8" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M8 64h84Q82 88 68 88H30Q16 82 8 64z" fill="#a2602c" stroke="#2a1a10" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><path d="M14 74h72q-6 13-18 14H30q-10-3-16-14z" fill="#6f3d18"/><path d="M6 92q11-7 22 0t22 0t22 0t22 0" fill="none" stroke="#bfeaf5" stroke-width="4" stroke-linecap="round"/>'
};
const icon = (key) => `<svg viewBox="0 0 100 100" aria-hidden="true">${ART[key]}</svg>`;

function tile(state, label) {
  const [top, side, edge] = { done: ["url(#g-done)", "#356a1c", "#e4ffb0"], open: ["url(#g-open)", "#7c4c1f", "#fff8dc"], locked: ["url(#g-locked)", "#5c3718", "#f3d7a6"] }[state];
  const face = state === "done"
    ? '<path d="M34 31 46 42 68 21" fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>'
    : `<text x="50" y="42" text-anchor="middle" font-size="27" font-weight="800" fill="#fff" stroke="#5b3715" stroke-width="5" paint-order="stroke">${label}</text>`;
  return `<svg viewBox="0 0 100 86" aria-hidden="true"><path d="M5 34 50 64 95 34V49L50 80 5 49z" fill="${side}" stroke="${side}" stroke-width="8" stroke-linejoin="round"/>
    <path d="M50 5 95 34 50 64 5 34z" fill="${top}" stroke="${top}" stroke-width="9" stroke-linejoin="round"/>
    <path d="M7 34 50 7 93 34" fill="none" stroke="${edge}" stroke-width="3" stroke-linecap="round"/>
    <path d="M50 13 83 34 50 56 17 34z M50 22 70 34 50 47 30 34z" fill="none" stroke="#0000002e" stroke-width="2.5" stroke-linejoin="round"/>
    <path d="M22 50v12M36 59v13M64 59v13M79 50v12" stroke="#0004" stroke-width="3" stroke-linecap="round"/>${face}</svg>`;
}

let viewChapter = null;
function renderMap() {
  const map = $("puzzleMap");
  const firstOpen = puzzles.find((p) => !solved.has(p.id));
  const c = viewChapter ?? (firstOpen ? firstOpen.chapter : 0);
  const [ground, chapterIcon, decos] = THEMES[c];
  const list = puzzles.map((p, i) => [p, i]).filter(([p]) => p.chapter === c);
  const done = list.filter(([p]) => solved.has(p.id)).length;
  const nextAt = list.findIndex(([p]) => !solved.has(p.id));
  map.style.setProperty("--c", ground);
  map.innerHTML = `${DEFS}<header><b>${icon(chapterIcon)}</b><div><small>CHẶNG ${c + 1}/8</small><h2>${list[0][0].chapterName}</h2></div></header>
    <div class="field"><div class="ground" style="height:${list.length * 46 + 130}px"></div></div>
    <footer><div><progress max="${list.length}" value="${done}"></progress><span>${done}/${list.length}</span></div>
      <div><button id="chapterBtn" aria-label="Chọn chặng">☰</button><button id="solveBtn">${nextAt < 0 ? "Chặng tiếp theo" : "Giải câu đố"}</button></div>
      <nav id="chapters" hidden></nav></footer>`;
  const field = map.querySelector(".field"), ground_ = map.querySelector(".ground");
  // Đường đi chéo: 5 bước sang phải rồi 5 bước sang trái
  const xAt = (n) => (Math.abs(((n + 2) % 10) - 5) - 2.5) * -52;
  list.forEach(([p, i], n) => {
    const ok = solved.has(p.id), open = n === nextAt;
    const b = document.createElement("button");
    b.className = `step${open ? " now" : ""}`;
    b.disabled = !ok && !open;
    b.style.cssText = `bottom:${n * 46 + 20}px;left:calc(50% + ${xAt(n)}px);z-index:${40 - n}`;
    b.setAttribute("aria-label", `Câu ${n + 1}${ok ? ", đã xong" : open ? "" : ", đang khóa"}`);
    b.innerHTML = tile(ok ? "done" : open ? "open" : "locked", n + 1);
    if (open) b.insertAdjacentHTML("beforeend", `<span class="me"><i>${(user || "?")[0].toUpperCase()}</i>
      <svg viewBox="0 0 60 70"><ellipse cx="30" cy="62" rx="22" ry="7" fill="#0004"/><path d="M12 60q4-22 13-28h10q9 6 13 28-18 10-36 0z" fill="#5aa832"/><ellipse cx="30" cy="32" rx="14" ry="5" fill="#6fc23f"/><circle cx="30" cy="18" r="13" fill="#7fd24a"/><circle cx="25" cy="13" r="4" fill="#fff6"/></svg></span>`);
    b.onclick = () => openPuzzle(i);
    ground_.appendChild(b);
    // Cảnh vật: chỗ có chỗ không, mỗi món một cỡ
    const seed = c * 100 + n * 7 + 1, side = xAt(n) > 0 ? -1 : 1;
    if (rnd(seed) < 0.55) {
      const art = decos[Math.floor(rnd(seed + 1) * decos.length)];
      const size = Math.round(70 + rnd(seed + 2) * 60), x = xAt(n) + side * (125 + rnd(seed + 3) * 70);
      ground_.insertAdjacentHTML("beforeend", `<svg class="scene" viewBox="0 0 100 100" style="width:${size}px;bottom:${n * 46 + Math.round(rnd(seed + 4) * 30)}px;left:calc(50% + ${Math.round(x)}px);z-index:${39 - n}">${shadow}${ART[art]}</svg>`);
    }
    for (let k = 0; k < 3; k++) { // hoa và cụm cỏ nhỏ
      const r = seed + 20 + k * 5;
      if (rnd(r) < 0.5) ground_.insertAdjacentHTML("beforeend", `<i class="${rnd(r + 1) < 0.5 ? "flower" : "tuft"}" style="bottom:${n * 46 + Math.round(rnd(r + 2) * 46)}px;left:${Math.round(rnd(r + 3) * 94) + 2}%"></i>`);
    }
  });
  map.querySelector("#solveBtn").onclick = () => {
    if (nextAt >= 0) return openPuzzle(list[nextAt][1]);
    viewChapter = (c + 1) % THEMES.length;
    renderMap();
  };
  const nav = map.querySelector("#chapters");
  THEMES.forEach(([, ic], k) => {
    const b = document.createElement("button");
    b.innerHTML = `${icon(ic)}<span>${k + 1}</span>`;
    b.onclick = () => { viewChapter = k; renderMap(); };
    nav.appendChild(b);
  });
  map.querySelector("#chapterBtn").onclick = () => { nav.hidden = !nav.hidden; };
  field.scrollTop = field.scrollHeight - field.clientHeight - Math.max(0, Math.max(nextAt, 0) * 46 - field.clientHeight / 2);
}

function openPuzzle(i) { viewChapter = puzzles[i].chapter; index = i; inPuzzle = true; start(); }
function showMap() { inPuzzle = false; start(); }

function render() {
  const board = $("board");
  board.innerHTML = "";
  const flipped = settings.mode === "bot" ? settings.side === "b" : settings.mode === "lesson" ? lessons[lessonIndex].side === "b" : puzzles[index].fen.split(" ")[1] === "b";
  const review = isReviewing();
  // Khi xem lại chỉ dựng bản sao để hiển thị, ván thật (game) giữ nguyên
  const shown = !review ? game : viewIndex < 0 ? new Chess() : new Chess(history[viewIndex].fen);
  const marked = settings.mode === "bot" ? history[viewIndex] : lastMove;
  const targets = selected ? game.moves({ square: selected, verbose: true }) : [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const file = flipped ? 7 - col : col;
      const rank = flipped ? row + 1 : 8 - row;
      const name = FILES[file] + rank;
      const piece = shown.get(name);
      const sq = document.createElement("button");
      sq.className = "square " + ((file + rank) % 2 === 0 ? "light" : "dark");
      sq.setAttribute("aria-label", name);
      if (selected === name || (marked && (marked.from === name || marked.to === name))) sq.classList.add("hl");
      if (piece && piece.type === "k" && piece.color === shown.turn() && shown.in_check()) sq.classList.add("check");
      const target = targets.find((m) => m.to === name);
      if (target) {
        sq.classList.add("target");
        if (target.captured) sq.classList.add("capture");
      }
      sq.innerHTML = (piece ? pieceSvg(piece) : "") +
        (col === 0 ? `<span class="coord rank">${rank}</span>` : "") +
        (row === 7 ? `<span class="coord file">${FILES[file]}</span>` : "");
      if (!review && piece && piece.color === game.turn()) sq.classList.add("mine");
      sq.onclick = (e) => { if (e.detail === 0) clickSquare(name); }; // bàn phím
      board.appendChild(sq);
    }
  }
  drawArrow(flipped);
}

function clickSquare(name) {
  if (locked || finished || isReviewing()) return;
  // Nhập thành: bấm Vua rồi bấm ô đích (g/c), hoặc bấm thẳng vào Xe
  const moves = selected ? game.moves({ square: selected, verbose: true }) : [];
  const move = moves.find((m) => m.to === name) || moves.find((m) =>
    (m.flags.includes("k") && name === "h" + m.from[1]) ||
    (m.flags.includes("q") && name === "a" + m.from[1]));
  if (move) {
    if (move.promotion) askPromotion(selected, move.to);
    else playMove(selected, move.to);
    return;
  }
  const piece = game.get(name);
  selected = piece && piece.color === game.turn() && selected !== name ? name : null;
  render();
}

// ---- Bảng ăn mừng ----
function closeCelebration() {
  document.querySelector(".party")?.remove();
}

function celebrate(message, actionText, action, lost = false) {
  const current = token;
  setTimeout(() => {
    // Không hiện nếu đã sang ván khác hoặc đã rẽ nhánh
    if (current !== token || !finished) return;
    closeCelebration();
    const box = document.createElement("div");
    box.className = lost ? "overlay party lost" : "overlay party";
    box.innerHTML = `<div class="party-box" role="dialog" aria-modal="true">
      <div class="trophy">${lost ? "😢" : "🏆"}</div><h2>${lost ? "Bạn thua rồi!" : "Chiếu hết!"}</h2><p>${message}</p>
      <button class="primary" data-a="go">${actionText}</button>
      <button data-a="close">Xem bàn cờ</button></div>`;
    const colors = ["#81b64c", "#f7c66a", "#ff6b6b", "#5bc0eb", "#ffffff"];
    for (let i = 0; i < (lost ? 0 : 80); i++) { // thua thì không có pháo giấy
      const bit = document.createElement("i");
      bit.style.cssText = `left:${Math.random() * 100}%;background:${colors[i % 5]};animation-delay:${Math.random() * 1.2}s;animation-duration:${2 + Math.random() * 2}s`;
      box.appendChild(bit);
    }
    box.querySelector('[data-a="go"]').onclick = () => { closeCelebration(); action(); };
    box.querySelector('[data-a="close"]').onclick = closeCelebration;
    document.body.appendChild(box);
    box.querySelector("button").focus();
  }, 500);
}

// ---- Bài học khai cuộc ----
function startLesson() {
  const lesson = lessons[lessonIndex];
  game = new Chess();
  step = 0; selected = null; lastMove = null; locked = false; finished = false;
  ["botBox", "puzzleBox", "matchPanel", "hint", "promotion"].forEach((id) => { $(id).hidden = true; });
  document.querySelector("main").classList.add("with-sheet");
  extended = false;
  $("moreBtn").hidden = true;
  document.querySelectorAll(".seg[id]").forEach((seg) =>
    [...seg.children].forEach((b) => b.classList.toggle("on", b.dataset.v === settings[seg.id])));
  $("resetBtn").textContent = "↺ Học lại";
  $("nextBtn").hidden = false;
  $("nextBtn").disabled = false;
  $("lessonSelect").value = String(lessonIndex);
  $("title").textContent = lesson.title;
  $("description").textContent = lesson.intro;
  say(lesson.side === "w" ? `Chào bạn! ${lesson.intro}\n\n${nextTip()}` : `Chào bạn! Bạn cầm Đen. ${lesson.intro}\n\nChờ Trắng đi trước nhé...`);
  render();
  if (lesson.side === "b") replyLesson("");
}

// Đối phương đi nước tiếp theo theo bài
function replyLesson(before) {
  const current = token;
  locked = true;
  setTimeout(() => {
    if (current !== token) return;
    const [san, note] = lessons[lessonIndex].moves[step++];
    lastMove = game.move(san);
    locked = false;
    render();
    playSound(lastMove);
    const text = `${before}Đối phương đi ${san}: ${note}`;
    if (step >= lessons[lessonIndex].moves.length) finishLesson(text);
    else say(`${text}\n\n${nextTip()}`);
  }, 900);
}

function checkLessonMove(move) {
  const lesson = lessons[lessonIndex];
  const [san, note] = lesson.moves[step];
  if (normalize(move.san) !== normalize(san)) {
    game.undo();
    lastMove = null;
    render();
    say(`Chưa phải ${move.san} đâu, không sao.\n\n${nextTip()}`);
    return;
  }
  step++;
  const text = `✓ Tốt lắm! ${san}: ${note}`;
  say(text);
  // Dựng xong thế khai cuộc là hoàn thành, phần sau chỉ học thêm nếu muốn
  if (step >= lesson.moves.length || (!extended && step >= lesson.key)) finishLesson(text);
  else replyLesson(`${text}\n`);
}

function finishLesson(text) {
  finished = true;
  solved.add(lessons[lessonIndex].id);
  saveProgress();
  updateProgress();
  if (user) syncProgress();
  const lesson = lessons[lessonIndex];
  const more = step < lesson.moves.length;
  say(`${text}\n\n🎓 Bạn đã dựng xong ${lesson.title}. Hoàn thành bài học!`);
  $("moreBtn").hidden = !more;
  render();
}

function say(text) { $("tutorText").textContent = text.trim(); }

function nextTip() {
  const [san, note] = lessons[lessonIndex].moves[step];
  return `👉 Nước của bạn: ${san} (đi theo mũi tên xanh). ${note}`;
}

function continueLesson() {
  extended = true; finished = false;
  $("moreBtn").hidden = true;
  say("Mình xem tiếp nhé...");
  replyLesson("");
}

// Mũi tên chỉ nước cần đi
function drawArrow(flipped) {
  const lesson = lessons[lessonIndex];
  if (settings.mode !== "lesson" || locked || finished || game.turn() !== lesson.side || step >= lesson.moves.length) return;
  const move = new Chess(game.fen()).move(lesson.moves[step][0]);
  if (!move) return;
  const point = (sq) => {
    const x = FILES.indexOf(sq[0]), y = 8 - Number(sq[1]);
    return flipped ? [7.5 - x, 7.5 - y] : [x + 0.5, y + 0.5];
  };
  const [x1, y1] = point(move.from), [x2, y2] = point(move.to);
  const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
  const length = Math.hypot(x2 - x1, y2 - y1);
  $("board").insertAdjacentHTML("beforeend", `<svg class="arrow" viewBox="0 0 8 8" aria-hidden="true">
    <path transform="translate(${x1} ${y1}) rotate(${angle})" d="M.25 -.09 H${length - 0.4} V-.25 L${length} 0 L${length - 0.4} .25 V.09 H.25 Z"/></svg>`);
}

// ---- Biên bản và tua nước đi ----
function recordMove(moveData) {
  if (settings.mode !== "bot") return;
  const atEnd = viewIndex === history.length - 1;
  history.push({ san: moveData.san, from: moveData.from, to: moveData.to, fen: game.fen() });
  if (atEnd) viewIndex = history.length - 1; // đang xem lại thì giữ nguyên chỗ xem
  renderMoveSheet();
  updateNavButtons();
  render();
}

function goToMove(index) {
  if (!$("promotion").hidden) return;
  viewIndex = Math.max(-1, Math.min(index, history.length - 1));
  selected = null;
  $("hint").hidden = true;
  renderMoveSheet();
  updateNavButtons();
  render();
}

function renderMoveSheet() {
  const sheet = $("sheet");
  sheet.innerHTML = "";
  history.forEach((m, i) => {
    if (i % 2 === 0) sheet.insertAdjacentHTML("beforeend", `<span>${i / 2 + 1}.</span>`);
    const b = document.createElement("button");
    b.textContent = m.san;
    if (i === viewIndex) b.className = "on";
    b.onclick = () => goToMove(i);
    sheet.appendChild(b);
  });
  // Chỉ cuộn trong khung biên bản, không kéo cả trang
  const current = sheet.querySelector(".on");
  if (!current) sheet.scrollTop = 0;
  else sheet.scrollTop = current.offsetTop - sheet.clientHeight + current.offsetHeight + 4;
}

function updateNavButtons() {
  $("firstBtn").disabled = $("prevBtn").disabled = viewIndex <= -1;
  $("fwdBtn").disabled = $("lastBtn").disabled = viewIndex >= history.length - 1;
  $("review").hidden = !isReviewing();
  $("pgnBtn").disabled = history.length === 0;
}

function resetMatchSession() {
  history = [];
  viewIndex = -1;
  renderMoveSheet();
  updateNavButtons();
}

function branchFromHere() {
  closeCelebration();
  token++; // bỏ nước bot đang tính dở
  cancelEngine();
  history = history.slice(0, viewIndex + 1);
  game = new Chess();
  history.forEach((m) => game.move(m.san)); // đi lại để giữ đúng luật lặp thế cờ
  selected = null; finished = false; locked = false;
  renderMoveSheet();
  updateNavButtons();
  render();
  if (checkGameOver()) return;
  if (game.turn() !== settings.side) botTurn();
  else setStatus("Đến lượt bạn.");
}

async function copyPgn() {
  try {
    await navigator.clipboard.writeText(game.pgn());
    $("pgnBtn").textContent = "Đã chép ✓";
    setTimeout(() => { $("pgnBtn").textContent = "Copy PGN"; }, 1500);
  } catch (e) {
    prompt("Sao chép PGN:", game.pgn());
  }
}

// ---- Kéo thả bằng chuột hoặc ngón tay ----
function startPointer(e) {
  unlockAudio();
  const square = e.target.closest(".square");
  if (!square || !e.isPrimary || e.button !== 0 || locked || finished || isReviewing()) return;
  const from = square.getAttribute("aria-label");
  const wasSelected = selected === from;
  if (!wasSelected) clickSquare(from);
  if (selected !== from) return;
  const current = token, x = e.clientX, y = e.clientY;
  let ghost = null;
  const source = () => $("board").querySelector(`[aria-label=${from}] .piece`);
  const move = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    if (!ghost) {
      if (Math.hypot(ev.clientX - x, ev.clientY - y) < 6 || !source()) return;
      const size = source().getBoundingClientRect().width;
      ghost = source().cloneNode(true);
      ghost.classList.add("ghost");
      ghost.style.width = ghost.style.height = `${size}px`;
      document.body.appendChild(ghost);
      source().style.opacity = "0.3";
    }
    ghost.style.left = `${ev.clientX}px`;
    ghost.style.top = `${ev.clientY}px`;
  };
  const end = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", end);
    removeEventListener("pointercancel", end);
    const dragged = ghost !== null;
    if (ghost) ghost.remove();
    if (source()) source().style.opacity = "";
    if (current !== token || ev.type === "pointercancel") return;
    if (!dragged) {
      if (wasSelected) clickSquare(from); // bấm lần hai để bỏ chọn
      return;
    }
    const drop = document.elementFromPoint(ev.clientX, ev.clientY)?.closest("#board .square");
    const to = drop?.getAttribute("aria-label");
    if (to && to !== from && selected === from) {
      const legal = game.moves({ square: from, verbose: true });
      const castleRook = legal.some((m) => (m.flags.includes("k") && to[0] === "h") || (m.flags.includes("q") && to[0] === "a"));
      if (legal.some((m) => m.to === to) || (castleRook && to[1] === from[1])) clickSquare(to);
    }
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", end);
  addEventListener("pointercancel", end);
}

// ---- Âm thanh tự tạo, không cần file ----
let audio = null;
function unlockAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  if (!audio) audio = new Ctx();
  if (audio.state === "suspended") audio.resume();
}
function knock(freq, delay = 0) {
  const t = audio.currentTime + delay;
  const osc = audio.createOscillator(), gain = audio.createGain();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(freq, t);
  osc.frequency.exponentialRampToValueAtTime(freq / 3, t + 0.08);
  gain.gain.setValueAtTime(0.5, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
  osc.connect(gain).connect(audio.destination);
  osc.start(t);
  osc.stop(t + 0.11);
}
function playSound(move) {
  if (!audio || !move) return;
  if (game.in_check()) { knock(700); knock(950, 0.09); }
  else if (move.captured) { knock(520); knock(300, 0.04); }
  else if (/[kq]/.test(move.flags)) { knock(330); knock(330, 0.13); }
  else knock(330);
}

function askPromotion(from, to) {
  locked = true;
  $("promoChoices").innerHTML = "";
  ["q", "r", "b", "n"].forEach((type) => {
    const b = document.createElement("button");
    b.setAttribute("aria-label", type);
    b.innerHTML = pieceSvg({ color: game.turn(), type });
    b.onclick = () => { $("promotion").hidden = true; locked = false; playMove(from, to, type); };
    $("promoChoices").appendChild(b);
  });
  $("promotion").hidden = false;
}

const normalize = (san) => san.replace(/[+#!?]/g, "");

function playMove(from, to, promotion) {
  const move = game.move({ from, to, promotion });
  if (!move) return;
  selected = null; lastMove = move;
  recordMove(move);
  $("hint").hidden = true;
  render();
  playSound(move);
  if (settings.mode === "bot") {
    if (!checkGameOver()) botTurn();
    return;
  }
  if (settings.mode === "lesson") return checkLessonMove(move);
  const solution = puzzles[index].solution;
  const expected = solution[step];
  const current = token;
  locked = true;
  if (normalize(move.san) !== normalize(expected) && !(expected.endsWith("#") && game.in_checkmate())) {
    setStatus(`✗ ${move.san} chưa đúng.`, "error");
    setTimeout(() => {
      if (current !== token) return;
      start();
      setStatus("✗ Chưa đúng, hãy thử lại!", "error");
    }, 900);
    return;
  }
  step++;
  if (step >= solution.length || game.in_checkmate()) {
    finished = true;
    solved.add(puzzles[index].id);
    saveProgress();
    updateProgress();
    if (user) syncProgress();
    $("nextBtn").disabled = false;
    setStatus("✓ Chính xác! Bạn đã giải được bài này.", "success");
    const chapter = puzzles[index].chapter;
    if (puzzles.every((p) => p.chapter !== chapter || solved.has(p.id)))
      celebrate(`Bạn đã hoàn thành chặng ${chapter + 1}!`, "Về bản đồ", () => { viewChapter = null; showMap(); });
    return;
  }
  setStatus("✓ Đúng! Đối phương đang đáp trả...", "success");
  setTimeout(() => {
    if (current !== token) return;
    lastMove = game.move(solution[step++]);
    locked = false;
    render();
    playSound(lastMove);
    setStatus("✓ Tìm nước tiếp theo!", "success");
  }, 600);
}

function checkGameOver() {
  if (!game.game_over()) return false;
  finished = true;
  if (!game.in_checkmate()) setStatus("Ván cờ hòa.");
  else if (game.turn() === settings.side) {
    setStatus("Bot đã chiếu hết. Thử lại nhé!", "error");
    celebrate("Bot đã chiếu hết. Xem lại biên bản rồi thử lại nhé!", "Chơi ván mới", start, true);
  }
  else {
    setStatus("🏆 Bạn đã chiếu hết bot!", "success");
    celebrate("Bạn đã thắng bot!", "Ván mới", start);
  }
  return true;
}

// ---- Stockfish WASM ----
function cancelEngine() {
  if (engine && engineBusy) { engine.terminate(); engine = null; }
  engineBusy = false;
}

function askEngine(fen, level) {
  return new Promise((resolve) => {
    if (engineBroken || typeof WebAssembly !== "object") return resolve(null);
    let timer;
    const fail = () => { clearTimeout(timer); engineBroken = true; engineBusy = false; resolve(null); };
    try {
      if (!engine) { engine = new Worker("vendor/stockfish.wasm.js"); engine.postMessage("uci"); }
    } catch (e) { return fail(); }
    engine.onerror = fail;
    engine.onmessage = (e) => {
      const line = String(e.data);
      if (!line.startsWith("bestmove")) return;
      clearTimeout(timer);
      engineBusy = false;
      resolve(line.split(" ")[1]);
    };
    timer = setTimeout(fail, 10000);
    engineBusy = true;
    engine.postMessage(`setoption name Skill Level value ${level.skill}`);
    engine.postMessage(`position fen ${fen}`);
    engine.postMessage(`go depth ${level.depth}`);
  });
}

// ---- Bot dự phòng khi không chạy được Stockfish ----
function evaluate(g) {
  let score = 0;
  for (const row of g.board()) for (const p of row) if (p) score += VALUES[p.type] * (p.color === g.turn() ? 1 : -1);
  return score;
}
function search(g, depth, alpha, beta) {
  if (g.in_checkmate()) return -1000 - depth;
  if (g.in_stalemate() || g.insufficient_material()) return 0;
  if (depth === 0) return evaluate(g);
  for (const m of g.moves()) {
    g.move(m);
    const s = -search(g, depth - 1, -beta, -alpha);
    g.undo();
    if (s >= beta) return beta;
    if (s > alpha) alpha = s;
  }
  return alpha;
}
function fallbackMove(levelName) {
  const moves = game.moves({ verbose: true }).sort(() => Math.random() - 0.5);
  if (levelName === "easy") return moves[0];
  const depth = levelName === "hard" ? 2 : 1;
  const g = new Chess(game.fen());
  let best = moves[0], bestScore = -Infinity;
  for (const m of moves) {
    g.move(m);
    const s = -search(g, depth - 1, -Infinity, Infinity);
    g.undo();
    if (s > bestScore) { bestScore = s; best = m; }
  }
  return best;
}

async function findMove(levelName) {
  const current = token;
  const uci = await askEngine(game.fen(), LEVELS[levelName]);
  if (current !== token) return null;
  if (uci && uci !== "(none)") return { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] };
  return fallbackMove(levelName);
}

async function botTurn() {
  const current = token;
  locked = true;
  setStatus("Bot đang suy nghĩ...");
  await new Promise((r) => setTimeout(r, 350));
  if (current !== token) return;
  const move = await findMove(settings.level);
  if (!move || current !== token) return;
  lastMove = game.move({ from: move.from, to: move.to, promotion: move.promotion });
  recordMove(lastMove);
  locked = false;
  render();
  playSound(lastMove);
  if (!checkGameOver()) setStatus("Đến lượt bạn.");
}

async function showHint() {
  if (settings.mode === "lesson") {
    if (locked || finished) return;
    $("hint").textContent = `Nước cần đi: ${lessons[lessonIndex].moves[step][0]}`;
    $("hint").hidden = false;
    return;
  }
  if (settings.mode === "puzzle") {
    $("hint").textContent = puzzles[index].hint;
    $("hint").hidden = false;
    return;
  }
  if (locked || finished || isReviewing()) return;
  const current = token;
  locked = true;
  const move = await findMove("hard");
  if (!move || current !== token) return;
  locked = false;
  $("hint").textContent = `Gợi ý: ${move.from} → ${move.to}`;
  $("hint").hidden = false;
}

async function init() {
  // Ai đã đăng nhập trên máy này thì vào thẳng, phiên được kiểm tra ngầm
  showUser(getOwner());
  document.querySelectorAll(".seg[id] button").forEach((b) => {
    b.onclick = () => { if (b.dataset.v === "puzzle") inPuzzle = false; settings[b.parentElement.id] = b.dataset.v; start(); };
  });
  $("mapBtn").onclick = showMap;
  $("puzzleSelect").onchange = (e) => { index = Number(e.target.value); start(); };
  $("resetBtn").onclick = start;
  $("board").addEventListener("pointerdown", startPointer);
  addEventListener("keydown", unlockAudio, { once: true });
  $("hintBtn").onclick = showHint;
  $("moreBtn").onclick = continueLesson;
  $("lessonSelect").onchange = (e) => { lessonIndex = Number(e.target.value); start(); };
  $("nextBtn").onclick = () => {
    if (settings.mode === "lesson") { lessonIndex = (lessonIndex + 1) % lessons.length; return start(); }
    if (puzzles[index + 1]?.chapter !== puzzles[index].chapter) return showMap();
    index++; start(); };
  $("firstBtn").onclick = () => goToMove(-1);
  $("prevBtn").onclick = () => goToMove(viewIndex - 1);
  $("fwdBtn").onclick = () => goToMove(viewIndex + 1);
  $("lastBtn").onclick = $("liveBtn").onclick = () => goToMove(history.length - 1);
  $("branchBtn").onclick = branchFromHere;
  $("pgnBtn").onclick = copyPgn;
  $("authForm").onsubmit = submitAuth;
  $("logoutBtn").onclick = logout;
  addEventListener("keydown", (e) => {
    if (!user || settings.mode !== "bot" || e.target.closest("input, textarea, select")) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    goToMove(viewIndex + (e.key === "ArrowLeft" ? -1 : 1));
  });
  try {
    const [sprite, data, lessonData] = await Promise.all(["assets/pieces.svg", "data/puzzles.json", "data/lessons.json"].map(async (url) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return res.text();
    }));
    $("sprite").innerHTML = sprite.slice(sprite.indexOf("<svg"));
    puzzles = JSON.parse(data);
    lessons = JSON.parse(lessonData);
    lessons.forEach((_, i) => $("lessonSelect").add(new Option("", String(i))));
    puzzles.forEach((_, i) => $("puzzleSelect").add(new Option("", String(i))));
    updateProgress();
    index = Math.max(puzzles.findIndex((p) => !solved.has(p.id)), 0);
    start();
    loadSession(); // không await: database chậm cũng không làm đứng trang
  } catch (e) {
    $("title").textContent = "Lỗi tải ứng dụng";
    setStatus(`${e.message}. Kiểm tra lại các file.`, "error");
    // Bảng đăng nhập đang che trang nên phải báo lỗi ngay trên bảng
    $("syncState").textContent = `Lỗi tải web: ${e.message}`;
  }
}
init();
