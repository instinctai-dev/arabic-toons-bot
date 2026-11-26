// arabic-toons-bot — Cloudflare Worker
// بوت تليجرام لموقع arabic-toons.com: تصفح + بحث + بث مباشر.
// الكتالوج في KV (مقسّم: أقسام + حلقات كل مسلسل على حدة) عشان السرعة.
// المبدأ: البوت بيودّي على صفحة الموقع بس — مفيش إعادة بث أو تخزين لروابط الفيديو الموقّعة.

const SITE = "https://www.arabic-toons.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PER_PAGE = 10;
const EP_PER_PAGE = 25;
const SEARCH_LIMIT = 60;

// (مفتاح, اسم القسم, العنوان, نوع العنصر)
const SECTIONS = [
  ["m", "movies", "🎬 أفلام", "movie"],
  ["t", "series", "📺 مسلسلات", "series"],
  ["b", "books", "📚 مكتبة الطفل", "book"],
  ["w", "wallpapers", "🖼 خلفيات", "wallpaper"],
  ["l", "live", "📡 بث مباشر", "live"],
];
const SECTION_BY_KEY = Object.fromEntries(SECTIONS.map((s) => [s[0], s]));

// ═══════════════ أدوات نصية ═══════════════
const DIAC = /[ؗ-ًؚ-ْٰـ]/g;
function norm(text) {
  let t = (text || "").replace(DIAC, "");
  for (const [a, b] of [["أ", "ا"], ["إ", "ا"], ["آ", "ا"], ["ٱ", "ا"], ["ى", "ي"], ["ئ", "ي"], ["ؤ", "و"], ["ة", "ه"]]) {
    t = t.split(a).join(b);
  }
  return t.replace(/\s+/g, " ").trim().toLowerCase();
}
function esc(t) {
  return (t || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function clip(t, n) {
  t = (t || "").trim();
  return t.length <= n ? t : t.slice(0, n).trimEnd() + "…";
}
function fmt(n) {
  return Number(n || 0).toLocaleString("en-US");
}
function decodeEntities(t) {
  return (t || "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
function stripTags(t) {
  return decodeEntities((t || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

// ═══════════════ الكتالوج (KV + كاش في الذاكرة) ═══════════════
function cache() {
  if (!globalThis.__cat || globalThis.__catInvalid) {
    globalThis.__cat = {};
    globalThis.__catInvalid = false;
  }
  return globalThis.__cat;
}
async function getMeta(env) {
  const c = cache();
  if (!c.meta) c.meta = JSON.parse(await env.CAT.get("meta")) || {};
  return c.meta;
}
async function getSection(env, key) {
  const c = cache();
  if (!c["sec:" + key]) c["sec:" + key] = JSON.parse(await env.CAT.get("sec:" + key)) || [];
  return c["sec:" + key];
}
async function getEpisodes(env, seriesId) {
  const c = cache();
  const k = "eps:" + seriesId;
  if (!c[k]) c[k] = JSON.parse(await env.CAT.get(k)) || [];
  return c[k];
}
function numId(it) {
  const v = String((it && it.id) || "");
  return /^\d+$/.test(v) ? parseInt(v, 10) : 0;
}
async function listing(env, key, sort) {
  const c = cache();
  const k = "list:" + key + ":" + (sort || "n");
  if (!c[k]) {
    const items = await getSection(env, key);
    const arr = items.slice();
    if (sort === "a") arr.sort((x, y) => norm(x.title).localeCompare(norm(y.title), "ar"));
    else arr.sort((x, y) => numId(y) - numId(x));
    c[k] = arr;
  }
  return c[k];
}
async function itemById(env, typ, id) {
  const sec = SECTIONS.find((s) => s[3] === typ);
  if (!sec) return null;
  const c = cache();
  const k = "idx:" + sec[0];
  if (!c[k]) {
    const m = new Map();
    for (const it of await getSection(env, sec[0])) m.set(String(it.id), it);
    c[k] = m;
  }
  return c[k].get(String(id)) || null;
}
async function stats(env) {
  const meta = await getMeta(env);
  const s = meta.stats || {};
  return {
    movies: s.movies || 0, series: s.series || 0, episodes: s.episodes || 0,
    books: s.books || 0, wallpapers: s.wallpapers || 0, live: s.live || 0,
  };
}
async function searchLocal(env, query) {
  const q = norm(query);
  if (q.length < 2) return [];
  const c = cache();
  if (!c.searchRows) {
    const rows = [];
    for (const key of ["m", "t", "b", "w"]) {
      for (const it of await getSection(env, key)) {
        rows.push([key, norm(it.title), norm(it.subtitle), it]);
      }
    }
    c.searchRows = rows;
  }
  const hits = [];
  for (const [key, title, sub, it] of c.searchRows) {
    if (!title) continue;
    let score = 0;
    if (title.startsWith(q)) score = 3;
    else if (title.includes(q)) score = 2;
    else if (sub && sub.includes(q)) score = 1;
    else continue;
    hits.push([score, title.length, key, it]);
  }
  hits.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  return hits.slice(0, SEARCH_LIMIT).map((h) => [h[2], h[3]]);
}

// ═══════════════ Telegram API ═══════════════
async function api(env, method, params) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(25000),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}
function sendMessage(env, chatId, text, kb) {
  const p = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (kb) p.reply_markup = kb;
  return api(env, "sendMessage", p);
}
function sendPhoto(env, chatId, photo, caption, kb) {
  const p = { chat_id: chatId, photo, caption: (caption || "").slice(0, 1024), parse_mode: "HTML" };
  if (kb) p.reply_markup = kb;
  return api(env, "sendPhoto", p);
}
async function editText(env, chatId, messageId, text, kb) {
  const p = { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (kb) p.reply_markup = kb;
  const r = await api(env, "editMessageText", p);
  if (!r.ok && !String(r.description || "").includes("not modified")) {
    return sendMessage(env, chatId, text, kb);
  }
  return r;
}
function deleteMessage(env, chatId, messageId) {
  return api(env, "deleteMessage", { chat_id: chatId, message_id: messageId });
}
function answerCb(env, cbId, text, alert) {
  const p = { callback_query_id: cbId };
  if (text) { p.text = text; p.show_alert = !!alert; }
  return api(env, "answerCallbackQuery", p);
}

// ═══════════════ الإعدادات والمشرفين (KV) ═══════════════
async function getCfg(env) {
  const c = cache();
  if (!c.cfg) c.cfg = JSON.parse(await env.CAT.get("cfg")) || {};
  return c.cfg;
}
async function saveCfg(env, cfg) {
  await env.CAT.put("cfg", JSON.stringify(cfg));
  cache().cfg = cfg;
}
async function getAdmins(env) {
  const c = cache();
  if (!c.admins) c.admins = JSON.parse(await env.CAT.get("admins")) || [];
  return c.admins;
}
async function saveAdmins(env, admins) {
  await env.CAT.put("admins", JSON.stringify(admins));
  cache().admins = admins;
}
function label(cfg, key, def) {
  return (cfg.labels && cfg.labels[key]) || def;
}
// تسجيل مستخدمي البوت
function trackUser(env, user) {
  if (!user || !user.id) return Promise.resolve();
  const id = String(user.id);
  const now = new Date().toISOString();
  return env.CAT.get("user:" + id).then((v) => {
    const prev = v ? JSON.parse(v) : null;
    if (prev && prev.last && Date.now() - Date.parse(prev.last) < 3600e3) return;
    return env.CAT.put("user:" + id, JSON.stringify({
      name: [user.first_name, user.last_name].filter(Boolean).join(" "),
      username: user.username || null,
      first: (prev && prev.first) || now,
      last: now,
      count: ((prev && prev.count) || 0) + 1,
    }));
  }).catch(() => {});
}

// ═══════════════ أزرار ═══════════════
const btn = (text, data) => ({ text, callback_data: data });
const urlBtn = (text, url) => ({ text, url });
const kbd = (rows) => ({ inline_keyboard: rows.filter((r) => r && r.length) });
const homeRow = () => [btn("🏠 الرئيسية", "H"), btn("🔍 بحث", "S")];
const fits = (data) => new TextEncoder().encode(data).length <= 64;

function shareUrl(item) {
  const page = item.url || SITE;
  return "https://t.me/share/url?url=" + encodeURIComponent(page) + "&text=" + encodeURIComponent(item.title || "");
}

// ═══════════════ الواجهات ═══════════════
async function homeView(env, userId) {
  const st = await stats(env);
  const cfg = await getCfg(env);
  const welcome = cfg.welcome || "🎬 <b>أرابيك تونز</b>\n<i>بوت مشاهدة موقع arabic-toons.com</i>";
  const text =
    welcome + "\n\n" +
    "📊 <b>المكتبة:</b>\n" +
    `🎬 ${st.movies} فيلم\n` +
    `📺 ${st.series} مسلسل (${fmt(st.episodes)} حلقة)\n` +
    `📚 ${st.books} كتاب\n` +
    `🖼 ${st.wallpapers} خلفية\n` +
    `📡 ${st.live} قنوات بث مباشر\n\n` +
    "اختار قسم من تحت 👇 أو ابعت أي كلمة للبحث.";
  const rows = [
    [btn(label(cfg, "m", "🎬 أفلام"), "L:m:n:0"), btn(label(cfg, "t", "📺 مسلسلات"), "L:t:n:0")],
    [btn(label(cfg, "b", "📚 مكتبة الطفل"), "L:b:n:0"), btn(label(cfg, "w", "🖼 خلفيات"), "L:w:n:0")],
    [btn(label(cfg, "l", "📡 البث المباشر"), "L:l:n:0"), btn(label(cfg, "s", "🔍 بحث"), "S")],
    [btn(label(cfg, "a", "ℹ️ عن البوت"), "A")],
  ];
  if (await canManage(env, userId)) {
    rows.push([btn("📊 إحصائيات", "ST"), btn("🔄 تحديث الكتالوج", "RF")]);
    const adminRow = [btn("👥 المستخدمين", "US:0"), btn("✏️ تعديل البوت", "ED")];
    if (String(userId) === String(env.OWNER_ID)) adminRow.push(btn("🛡 المشرفين", "AD"));
    rows.push(adminRow);
  }
  return [text, kbd(rows)];
}

async function listView(env, sec, sort, page) {
  const cfg = await getCfg(env);
  const [, , defTitle] = SECTION_BY_KEY[sec];
  const title = label(cfg, sec, defTitle);
  const items = await listing(env, sec, sort);
  const total = items.length;
  if (total === 0) {
    return [`${title}\n\nمفيش محتوى في القسم ده حاليًا.`, kbd([homeRow()])];
  }
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  page = Math.max(0, Math.min(page, pages - 1));
  const chunk = items.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  const head = `${title}\n<i>${total} عنصر — صفحة ${page + 1} من ${pages}</i>\n\nاختار 👇`;
  const rows = [];
  for (let offset = 0; offset < chunk.length; offset += 2) {
    const row = [];
    for (let i = offset; i < Math.min(offset + 2, chunk.length); i++) {
      const it = chunk[i];
      const idx = page * PER_PAGE + i;
      row.push(btn(clip(it.title, 32), `I:${sec}:${sort}:${idx}`));
    }
    rows.push(row);
  }
  if (sec === "m" || sec === "t") {
    rows.push([
      btn((sort === "n" ? "• " : "") + "🆕 الأحدث", `L:${sec}:n:0`),
      btn((sort === "a" ? "• " : "") + "🔤 أبجدي", `L:${sec}:a:0`),
    ]);
  }
  const nav = [];
  if (pages > 1) nav.push(btn("⬅️", `L:${sec}:${sort}:${page - 1}`));
  nav.push(btn("🏠", "H"), btn("🔍", "S"));
  if (pages > 1) nav.push(btn("➡️", `L:${sec}:${sort}:${page + 1}`));
  rows.push(nav);
  return [head, kbd(rows)];
}

const EPG_NOISE = /\s*(يعرض الآن|ينتهي خلال|في \d+\s*(دقيقة|ساعات?|ساعة)).*$/;
function cleanEpg(text) {
  return clip((text || "").replace(EPG_NOISE, "").trim(), 120);
}

async function fetchText(url) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "ar,en;q=0.8" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return await r.text();
}

// يفك بلوكات <div class="epg-program ..."> مع توازن الـ divs المتداخلة
function parseEpg(html) {
  const programs = [];
  const openRe = /<div\b[^>]*class="([^"]*)"[^>]*>/g;
  let m;
  while ((m = openRe.exec(html)) !== null) {
    const tokens = (m[1] || "").split(/\s+/);
    if (!tokens.includes("epg-program")) continue;
    let depth = 1;
    const tagRe = /<\/?div\b[^>]*>/g;
    tagRe.lastIndex = openRe.lastIndex;
    let t;
    while (depth > 0 && (t = tagRe.exec(html)) !== null) {
      if (t[0].startsWith("</")) depth--;
      else if (!t[0].endsWith("/>")) depth++;
    }
    const end = t ? tagRe.lastIndex - t[0].length : html.length;
    const block = html.slice(openRe.lastIndex, end);
    programs.push({ text: stripTags(block), current: tokens.includes("current") });
    openRe.lastIndex = tagRe.lastIndex;
  }
  return programs;
}

// دليل البرامج من صفحة القناة: اللي بيعرض دلوقتي + اللي بعده
async function liveInfo(pageUrl) {
  if (!pageUrl) return null;
  let html;
  try {
    html = await fetchText(pageUrl);
  } catch (e) {
    return null;
  }
  const programs = parseEpg(html).filter((p) => !(p.text || "").includes("جدول البرامج غير متاح"));
  if (!programs.length) return { empty: true };
  const cur = programs.find((p) => p.current) || null;
  let nxt = null;
  if (cur) {
    const i = programs.indexOf(cur);
    if (i + 1 < programs.length) nxt = programs[i + 1];
  } else {
    nxt = programs[0];
  }
  return {
    empty: false,
    current: cur ? cleanEpg(cur.text) : null,
    next: nxt ? cleanEpg(nxt.text) : null,
  };
}

async function itemView(env, sec, sort, idx) {
  const items = await listing(env, sec, sort);
  if (!items.length || idx < 0 || idx >= items.length) {
    return [null, "مش لاقي العنصر ده 🤷", kbd([homeRow()])];
  }
  const it = items[idx];
  const back = `L:${sec}:${sort}:${Math.floor(idx / PER_PAGE)}`;

  if (sec === "m") {
    const rating = it.rating || {};
    const lines = [`🎬 <b>${esc(it.title)}</b>`];
    if (rating.score) lines.push(`⭐ <b>${rating.score}</b>${rating.votes ? " · " + rating.votes + " تقييم" : ""}`);
    const story = it.story || it.description;
    if (story) lines.push(`\n📝 ${esc(clip(story, 600))}`);
    const rows = [
      [urlBtn("▶️ شاهد على الموقع", it.url || SITE)],
      [urlBtn("🔗 مشاركة", shareUrl(it)), btn("⬅️ رجوع", back)],
    ];
    return [it.poster || it.image, lines.join("\n"), kbd(rows)];
  }

  if (sec === "t") {
    const eps = it.eps || 0;
    const lines = [`📺 <b>${esc(it.title)}</b>`];
    if (eps) lines.push(`<i>${eps} حلقة متاحة</i>`);
    if (it.story) lines.push(`\n📝 ${esc(clip(it.story, 450))}`);
    const rows = [];
    if (eps) rows.push([btn(`▶️ الحلقات (${eps})`, `E:${it.id}:0`)]);
    rows.push([urlBtn("🌐 صفحة المسلسل", it.url || SITE)]);
    rows.push([urlBtn("🔗 مشاركة", shareUrl(it)), btn("⬅️ رجوع", back)]);
    return [it.poster || it.image, lines.join("\n"), kbd(rows)];
  }

  if (sec === "b") {
    const lines = [`📚 <b>${esc(it.title)}</b>`, "\n<i>كتاب PDF — مكتبة الطفل</i>"];
    const rows = [[urlBtn("📖 اقرأ على الموقع", it.url || SITE)]];
    if (it.pdf_url) rows.push([urlBtn("📄 تحميل PDF", it.pdf_url)]);
    rows.push([urlBtn("🔗 مشاركة", shareUrl(it)), btn("⬅️ رجوع", back)]);
    return [it.poster || it.image, lines.join("\n"), kbd(rows)];
  }

  if (sec === "w") {
    const lines = [`🖼 <b>${esc(it.title)}</b>`];
    const rows = [
      [urlBtn("📥 تحميل بالحجم الكامل", it.image || SITE)],
      [urlBtn("🌐 الصفحة", it.url || SITE), btn("⬅️ رجوع", back)],
    ];
    return [it.image, lines.join("\n"), kbd(rows)];
  }

  // live
  const lines = [`📡 <b>${esc(it.title)}</b>`];
  const info = await liveInfo(it.url);
  if (info === null) {
    lines.push("\n⚠️ مش قادر أجيب دليل البرامج دلوقتي.");
  } else if (info.empty) {
    lines.push("\n<i>دليل البرامج مش متاح للقناة دي حاليًا.</i>");
  } else {
    if (info.current) lines.push(`\n🕐 <b>بيعرض دلوقتي:</b>\n${esc(info.current)}`);
    if (info.next) lines.push(`\n⏭ <b>بعده:</b>\n${esc(info.next)}`);
  }
  const rows = [
    [urlBtn("📡 شاهد البث", it.url || SITE)],
    [btn("🔄 تحديث", `I:${sec}:${sort}:${idx}`), btn("⬅️ رجوع", back)],
  ];
  return [null, lines.join("\n"), kbd(rows)];
}

async function episodesView(env, seriesId, page) {
  const s = await itemById(env, "series", seriesId);
  if (!s) return ["مش لاقي المسلسل 🤷", kbd([homeRow()])];
  const eps = await getEpisodes(env, seriesId);
  if (!eps.length) {
    return [
      `📺 <b>${esc(s.title)}</b>\n\nمفيش حلقات متاحة.`,
      kbd([[urlBtn("🌐 صفحة المسلسل", s.url || SITE)], homeRow()]),
    ];
  }
  const pages = Math.max(1, Math.ceil(eps.length / EP_PER_PAGE));
  page = Math.max(0, Math.min(page, pages - 1));
  const chunk = eps.slice(page * EP_PER_PAGE, (page + 1) * EP_PER_PAGE);
  const text = `📺 <b>${esc(s.title)}</b>\n<i>${eps.length} حلقة — صفحة ${page + 1} من ${pages}</i>\n\nاختار الحلقة 👇`;
  const rows = [];
  for (let offset = 0; offset < chunk.length; offset += 5) {
    rows.push(chunk.slice(offset, offset + 5).map((ep) => btn(String(ep.num), `P:${seriesId}:${ep.num}`)));
  }
  const nav = [];
  if (pages > 1) nav.push(btn("⬅️", `E:${seriesId}:${page - 1}`));
  nav.push(btn("🏠", "H"));
  if (pages > 1) nav.push(btn("➡️", `E:${seriesId}:${page + 1}`));
  rows.push(nav);
  rows.push([urlBtn("🌐 صفحة المسلسل", s.url || SITE)]);
  return [text, kbd(rows)];
}

async function episodeView(env, seriesId, num) {
  const s = await itemById(env, "series", seriesId);
  const eps = s ? await getEpisodes(env, seriesId) : [];
  const ep = eps.find((e) => parseInt(e.num || 0, 10) === parseInt(num, 10));
  if (!s || !ep) return ["مش لاقي الحلقة 🤷", kbd([homeRow()])];
  const nums = eps.map((e) => parseInt(e.num || 0, 10));
  const text =
    `▶️ <b>${esc(s.title)}</b>\n<b>الحلقة ${ep.num}</b>\n\n` +
    "<i>المشاهدة على الموقع — الجودة والسرعة زي الموقع بالظبط.</i>";
  const rows = [[urlBtn("▶️ شاهد على الموقع", ep.url || s.url || SITE)]];
  const nav = [];
  const i = nums.indexOf(parseInt(num, 10));
  if (i > 0) nav.push(btn("⬅️ السابقة", `P:${seriesId}:${nums[i - 1]}`));
  nav.push(btn("🎬 كل الحلقات", `E:${seriesId}:0`));
  if (i >= 0 && i < nums.length - 1) nav.push(btn("➡️ التالية", `P:${seriesId}:${nums[i + 1]}`));
  rows.push(nav);
  rows.push(homeRow());
  return [text, kbd(rows)];
}

async function aboutView(env) {
  const st = await stats(env);
  const text =
    "ℹ️ <b>عن البوت</b>\n\n" +
    "بوت غير رسمي لمكتبة <b>arabic-toons.com</b>:\n" +
    `🎬 ${st.movies} فيلم · 📺 ${st.series} مسلسل · 🎞 ${fmt(st.episodes)} حلقة\n` +
    `📚 ${st.books} كتاب · 🖼 ${st.wallpapers} خلفية · 📡 ${st.live} قنوات\n\n` +
    "<b>ليه المشاهدة على الموقع؟</b>\n" +
    "روابط الفيديو في الموقع موقّعة وبتنتهي بعد 6 ساعات ومربوطة بجهازك، فمينفعش تتشغّل جوه تليجرام. البوت بيوصّلك للصفحة على طول.\n\n" +
    "<i>الكلام والصور ملك أصحاب الموقع.</i>";
  return [text, kbd([[btn("🏠 الرئيسية", "H")]])];
}

async function statsText(env) {
  const st = await stats(env);
  const meta = await getMeta(env);
  return "📊 <b>إحصائيات</b>\n\n" +
    `🎬 ${st.movies} فيلم\n📺 ${st.series} مسلسل\n🎞 ${fmt(st.episodes)} حلقة\n` +
    `📚 ${st.books} كتاب\n🖼 ${st.wallpapers} خلفية\n📡 ${st.live} قناة\n\n` +
    `<i>آخر تحديث للكتالوج: ${meta.generated_at || "—"}</i>`;
}

// ═══════════════ البحث ═══════════════
const GROUP_KEY = { movies: "m", series: "t", books: "b", wallpapers: "w" };

async function searchRemote(env, query) {
  let data;
  try {
    const r = await fetch(`${SITE}/search_results.php?q=${encodeURIComponent(query)}&ajax=1`, {
      headers: { "User-Agent": UA, "Accept-Language": "ar,en;q=0.8" },
      signal: AbortSignal.timeout(20000),
    });
    data = await r.json();
  } catch (e) {
    return [];
  }
  const out = [];
  for (const [group, rows] of Object.entries(data.results || {})) {
    const key = GROUP_KEY[group];
    if (!key) continue;
    const typ = SECTION_BY_KEY[key][3];
    for (const row of rows || []) {
      const rid = String(row.id);
      let it = await itemById(env, typ, rid);
      if (!it) {
        it = { type: typ, id: rid, title: row.title, image: row.image, url: row.page_url, __remote: true };
      }
      out.push([key, it]);
    }
  }
  return out;
}

async function doSearch(env, query) {
  let results = await searchLocal(env, query);
  if (results.length < 5) {
    const seen = new Set(results.map(([, it]) => it.type + ":" + String(it.id)));
    for (const [key, it] of await searchRemote(env, query)) {
      const ident = it.type + ":" + String(it.id);
      if (seen.has(ident)) continue;
      seen.add(ident);
      results.push([key, it]);
    }
  }
  return results.slice(0, SEARCH_LIMIT);
}

// حالة البحث: لو الاستعلام طويل ومش بيستوعب callback_data، بنخزّن النتايج في KV ساعة
async function searchStateGet(env, chatId) {
  try { return JSON.parse(await env.CAT.get("st:" + chatId)) || null; } catch (e) { return null; }
}
function searchStatePut(env, chatId, state) {
  return env.CAT.put("st:" + chatId, JSON.stringify(state), { expirationTtl: 3600 });
}

function searchBackData(query) {
  const d = `R:0:${query}`;
  return fits(d) ? d : "R:S:0";
}

async function searchView(env, chatId, query, results, page) {
  if (!results || !results.length) {
    return ["🔍 مفيش نتايج.\n\nابعت كلمة تانية أو اختار قسم من الرئيسية.", kbd([homeRow()])];
  }
  let useState = !fits(`R:0:${query}`);
  if (useState) {
    await searchStatePut(env, chatId, {
      q: query,
      refs: results.map(([key, it]) => ({ k: key, id: String(it.id), u: it.__remote ? it.url : undefined })),
    });
  }
  const pages = Math.max(1, Math.ceil(results.length / PER_PAGE));
  page = Math.max(0, Math.min(page, pages - 1));
  const chunk = results.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  const text = `🔍 نتايج البحث عن: <b>${esc(query)}</b>\n<i>${results.length} نتيجة — صفحة ${page + 1} من ${pages}</i>\n\nاختار 👇`;
  const rows = [];
  for (let offset = 0; offset < chunk.length; offset += 2) {
    const row = [];
    for (let i = offset; i < Math.min(offset + 2, chunk.length); i++) {
      const [key, it] = chunk[i];
      const idx = page * PER_PAGE + i;
      if (it.__remote && it.url) row.push(urlBtn(clip(it.title, 30), it.url));
      else row.push(btn(clip(it.title, 30), useState ? `J:S:${idx}` : `J:${key}:${it.id}`));
    }
    rows.push(row);
  }
  const nav = [];
  const mk = (p) => (useState ? `R:S:${p}` : `R:${p}:${query}`);
  if (pages > 1) nav.push(btn("⬅️", mk(page - 1)));
  nav.push(btn("🏠", "H"));
  if (pages > 1) nav.push(btn("➡️", mk(page + 1)));
  rows.push(nav);
  return [text, kbd(rows)];
}

// عرض نتيجة بحث بالـ id من الكتالوج
async function itemViewById(env, key, id) {
  const typ = SECTION_BY_KEY[key][3];
  const items = await listing(env, key, "n");
  const idx = items.findIndex((it) => String(it.id) === String(id));
  if (idx >= 0) return itemView(env, key, "n", idx);
  const it = await itemById(env, typ, id);
  if (!it) return [null, "مش لاقي العنصر ده 🤷", kbd([homeRow()])];
  return [it.poster || it.image, `<b>${esc(it.title)}</b>`, kbd([[urlBtn("🌐 فتح الصفحة", it.url || SITE)], homeRow()])];
}

// ═══════════════ العرض (تعديل أو رسالة جديدة) ═══════════════
async function showText(env, chatId, viewArgs, cb) {
  const [text, keyboard] = viewArgs;
  const msg = cb && cb.message;
  if (msg && !msg.photo) {
    await editText(env, chatId, msg.message_id, text, keyboard);
  } else {
    if (msg) await deleteMessage(env, chatId, msg.message_id);
    await sendMessage(env, chatId, text, keyboard);
  }
}
async function showItem(env, chatId, viewArgs) {
  const [photo, text, keyboard] = viewArgs;
  if (photo) {
    const r = await sendPhoto(env, chatId, photo, text, keyboard);
    if (r.ok) return;
  }
  await sendMessage(env, chatId, text, keyboard);
}

function isOwner(env, user) {
  return !!(env.OWNER_ID && user && String(user.id) === String(env.OWNER_ID));
}
async function canManage(env, userOrId) {
  const id = String((userOrId && userOrId.id) || userOrId || "");
  if (!id || id === "undefined") return false;
  if (env.OWNER_ID && id === String(env.OWNER_ID)) return true;
  const admins = await getAdmins(env);
  return admins.includes(id);
}

// ═══════════════ شاشات الإدارة ═══════════════
async function usersView(env, page) {
  // عدد المستخدمين من مفاتيح user:*
  const ids = [];
  let cursor;
  do {
    const r = await env.CAT.list({ prefix: "user:", limit: 1000, cursor });
    for (const k of r.keys || []) ids.push(k.name.slice(5));
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  const total = ids.length;
  const per = 10;
  const pages = Math.max(1, Math.ceil(total / per));
  page = Math.max(0, Math.min(page, pages - 1));
  const lines = [`👥 <b>مستخدمو البوت:</b> ${total}`, ""];
  for (const id of ids.slice(page * per, (page + 1) * per)) {
    try {
      const u = JSON.parse(await env.CAT.get("user:" + id));
      const name = esc(u.name || "—");
      const un = u.username ? ` @${esc(u.username)}` : "";
      lines.push(`• <b>${name}</b>${un}\n  <code>${id}</code> — آخر ظهور: ${(u.last || "").slice(0, 10)}`);
    } catch (e) { lines.push(`• <code>${id}</code>`); }
  }
  if (!total) lines.push("مفيش مستخدمين متسجلين لسه.");
  const rows = [];
  const nav = [];
  if (pages > 1) nav.push(btn("⬅️", `US:${page - 1}`));
  nav.push(btn("🏠 الرئيسية", "H"));
  if (pages > 1) nav.push(btn("➡️", `US:${page + 1}`));
  rows.push(nav);
  return [lines.join("\n"), kbd(rows)];
}

async function adminsView(env) {
  const admins = await getAdmins(env);
  const lines = ["🛡 <b>المشرفين</b>\n"];
  if (!admins.length) lines.push("مفيش مشرفين. المالك بس اللي يقدر يدير كل حاجة.");
  else lines.push("المشرف يقدر يستخدم الإحصائيات والتحديث والتعديل.\n");
  const rows = [];
  for (const id of admins) {
    let name = "";
    try { name = (JSON.parse(await env.CAT.get("user:" + id)) || {}).name || ""; } catch (e) {}
    lines.push(`• ${esc(name || "مشرف")} — <code>${id}</code>`);
    rows.push([btn(`🗑 حذف ${name || id}`.slice(0, 40), `AD:del:${id}`)]);
  }
  rows.push([btn("➕ إضافة مشرف", "AD:add")]);
  rows.push([btn("🏠 الرئيسية", "H")]);
  return [lines.join("\n"), kbd(rows)];
}

const EDITABLE = [
  ["welcome", "📝 نص الترحيب"],
  ["label:m", "زرار الأفلام"],
  ["label:t", "زرار المسلسلات"],
  ["label:b", "زرار مكتبة الطفل"],
  ["label:w", "زرار الخلفيات"],
  ["label:l", "زرار البث المباشر"],
  ["label:s", "زرار البحث"],
  ["label:a", "زرار عن البوت"],
];
function fieldName(field) {
  const f = EDITABLE.find(([k]) => k === field);
  return f ? f[1] : field;
}
async function editView(env) {
  const cfg = await getCfg(env);
  const lines = ["✏️ <b>تعديل البوت</b>\nاختار اللي عايز تغيره وبعدين ابعت النص الجديد:"];
  const rows = [];
  for (const [key, name] of EDITABLE) {
    let cur;
    if (key === "welcome") cur = cfg.welcome ? "مخصّص" : "افتراضي";
    else {
      const sec = key.split(":")[1];
      cur = (cfg.labels && cfg.labels[sec]) || (SECTION_BY_KEY[sec] ? SECTION_BY_KEY[sec][2] : "🔍 بحث");
      if (sec === "s") cur = (cfg.labels && cfg.labels.s) || "🔍 بحث";
      if (sec === "a") cur = (cfg.labels && cfg.labels.a) || "ℹ️ عن البوت";
    }
    rows.push([btn(`${name}: ${clip(String(cur), 24)}`, `EDF:${key}`)]);
  }
  rows.push([btn("↩️ استرجاع الافتراضي", "EDF:reset")]);
  rows.push([btn("🏠 الرئيسية", "H")]);
  return [lines.join("\n"), kbd(rows)];
}

async function setPending(env, chatId, value) {
  if (value === null) await env.CAT.delete("pend:" + chatId);
  else await env.CAT.put("pend:" + chatId, value, { expirationTtl: 600 });
}
async function getPending(env, chatId) {
  return await env.CAT.get("pend:" + chatId);
}

// ═══════════════ المعالجات ═══════════════
async function onMessage(env, msg) {
  const chatId = msg.chat.id;
  const user = msg.from || {};
  const text = (msg.text || "").trim();
  if (!text) {
    await sendMessage(env, chatId, "ابعت كلمة للبحث 🔍 أو /start للقائمة.", kbd([homeRow()]));
    return;
  }
  // لو فيه تعديل مستني من المالك/مشرف، الرسالة دي هي القيمة الجديدة
  const pending = await getPending(env, chatId);
  if (pending && (await canManage(env, user))) {
    if (text === "/cancel") {
      await setPending(env, chatId, null);
      await sendMessage(env, chatId, "اتلغى التعديل.", kbd([homeRow()]));
      return;
    }
    if (!text.startsWith("/")) {
      await applyPending(env, chatId, pending, text);
      return;
    }
    await setPending(env, chatId, null);
  }
  if (text.startsWith("/")) {
    const cmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();
    if (cmd === "/start" || cmd === "/menu" || cmd === "/help") {
      const [t, k] = await homeView(env, user.id);
      await sendMessage(env, chatId, t, k);
    } else if (cmd === "/about") {
      const [t, k] = await aboutView(env);
      await sendMessage(env, chatId, t, k);
    } else if (cmd === "/myid") {
      await sendMessage(env, chatId, `🆔 الـ ID بتاعك: <code>${user.id}</code>`);
    } else if (cmd === "/search") {
      const q = text.slice(text.indexOf(cmd) + cmd.length).trim();
      if (q) {
        const results = await doSearch(env, q);
        const [t, k] = await searchView(env, chatId, q, results, 0);
        await sendMessage(env, chatId, t, k);
      } else {
        await sendMessage(env, chatId, "ابعت الكلمة اللي عايز تبحث عنها 👇");
      }
    } else if (cmd === "/stats") {
      if (!(await canManage(env, user))) {
        await sendMessage(env, chatId, "الأمر ده للمالك والمشرفين بس 🔒");
        return;
      }
      await sendMessage(env, chatId, await statsText(env), kbd([homeRow()]));
    } else if (cmd === "/refresh") {
      if (!(await canManage(env, user))) {
        await sendMessage(env, chatId, "الأمر ده للمالك والمشرفين بس 🔒");
        return;
      }
      globalThis.__catInvalid = true;
      const st = await stats(env);
      await sendMessage(env, chatId, "✅ اتحدّث الكتالوج: " + JSON.stringify(st));
    } else {
      await sendMessage(env, chatId, "أمر مش معروف. جرّب /start", kbd([homeRow()]));
    }
    return;
  }
  const results = await doSearch(env, text);
  const [t, k] = await searchView(env, chatId, text, results, 0);
  await sendMessage(env, chatId, t, k);
}

async function onCallback(env, cb) {
  const chatId = cb.message.chat.id;
  const data = cb.data || "";
  const ack = answerCb(env, cb.id);
  try {
    if (data === "H") {
      await showText(env, chatId, await homeView(env, (cb.from || {}).id), cb);
    } else if (data === "ST") {
      if (!(await canManage(env, cb.from))) {
        await answerCb(env, cb.id, "الأمر ده للمالك والمشرفين بس 🔒", true);
      } else {
        await showText(env, chatId, [await statsText(env), kbd([homeRow()])], cb);
      }
    } else if (data === "RF") {
      if (!(await canManage(env, cb.from))) {
        await answerCb(env, cb.id, "الأمر ده للمالك والمشرفين بس 🔒", true);
      } else {
        globalThis.__catInvalid = true;
        const st = await stats(env);
        await sendMessage(env, chatId, "✅ اتحدّث الكتالوج: " + JSON.stringify(st));
      }
    } else if (data.startsWith("US:")) {
      if (!(await canManage(env, cb.from))) {
        await answerCb(env, cb.id, "للمالك والمشرفين بس 🔒", true);
      } else {
        await showText(env, chatId, await usersView(env, parseInt(data.split(":")[1], 10)), cb);
      }
    } else if (data === "AD" || data.startsWith("AD:")) {
      if (!isOwner(env, cb.from)) {
        await answerCb(env, cb.id, "إدارة المشرفين للمالك بس 🔒", true);
      } else if (data === "AD") {
        await showText(env, chatId, await adminsView(env), cb);
      } else if (data === "AD:add") {
        await setPending(env, chatId, "admin_add");
        await sendMessage(env, chatId, "ابعت Telegram ID بتاع المشرف الجديد (أرقام بس)، أو /cancel للإلغاء.");
      } else if (data.startsWith("AD:del:")) {
        const id = data.split(":")[2];
        const admins = (await getAdmins(env)).filter((a) => a !== id);
        await saveAdmins(env, admins);
        await answerCb(env, cb.id, "اتحذف ✅");
        await showText(env, chatId, await adminsView(env), cb);
      }
    } else if (data === "ED" || data.startsWith("EDF:")) {
      if (!(await canManage(env, cb.from))) {
        await answerCb(env, cb.id, "للمالك والمشرفين بس 🔒", true);
      } else if (data === "ED") {
        await showText(env, chatId, await editView(env), cb);
      } else if (data === "EDF:reset") {
        await saveCfg(env, {});
        await answerCb(env, cb.id, "رجعنا للافتراضي ✅");
        await showText(env, chatId, await editView(env), cb);
      } else {
        const field = data.slice(4);
        await setPending(env, chatId, "edit:" + field);
        await sendMessage(env, chatId, `✏️ ابعت النص الجديد لـ «${fieldName(field)}»، أو /cancel للإلغاء.`);
      }
    } else if (data === "A") {
      await showText(env, chatId, await aboutView(env), cb);
    } else if (data === "S") {
      await sendMessage(env, chatId, "🔍 ابعت كلمة البحث 👇");
    } else if (data.startsWith("L:")) {
      const [, sec, sort, page] = data.split(":");
      await showText(env, chatId, await listView(env, sec, sort, parseInt(page, 10)), cb);
    } else if (data.startsWith("I:")) {
      const [, sec, sort, idx] = data.split(":");
      await showItem(env, chatId, await itemView(env, sec, sort, parseInt(idx, 10)));
    } else if (data.startsWith("E:")) {
      const [, sid, page] = data.split(":");
      await showText(env, chatId, await episodesView(env, sid, parseInt(page, 10)), cb);
    } else if (data.startsWith("P:")) {
      const [, sid, num] = data.split(":");
      await showText(env, chatId, await episodeView(env, sid, num), cb);
    } else if (data.startsWith("R:S:")) {
      const st = await searchStateGet(env, chatId);
      if (!st) {
        await answerCb(env, cb.id, "النتايج دي قديمة — ابحث تاني", true);
      } else {
        const results = [];
        for (const r of st.refs || []) {
          const it = r.u ? { type: SECTION_BY_KEY[r.k][3], id: r.id, url: r.u, __remote: true } : await itemById(env, SECTION_BY_KEY[r.k][3], r.id);
          if (it) results.push([r.k, it]);
        }
        await showText(env, chatId, await searchView(env, chatId, st.q, results, parseInt(data.split(":")[2], 10)), cb);
      }
    } else if (data.startsWith("R:")) {
      const parts = data.split(":");
      const page = parseInt(parts[1], 10);
      const query = parts.slice(2).join(":");
      const results = await doSearch(env, query);
      await showText(env, chatId, await searchView(env, chatId, query, results, page), cb);
    } else if (data.startsWith("J:S:")) {
      const idx = parseInt(data.split(":")[2], 10);
      const st = await searchStateGet(env, chatId);
      const ref = st && (st.refs || [])[idx];
      if (!ref) {
        await answerCb(env, cb.id, "النتيجة دي مش متاحة — ابحث تاني", true);
      } else if (ref.u) {
        await answerCb(env, cb.id, "افتحها من زرار الصفحة", true);
      } else {
        await showItem(env, chatId, await itemViewById(env, ref.k, ref.id));
      }
    } else if (data.startsWith("J:")) {
      const [, key, id] = data.split(":");
      await showItem(env, chatId, await itemViewById(env, key, id));
    }
  } catch (e) {
    await sendMessage(env, chatId, "حصلت مشكلة مؤقتة 😕 جرّب تاني.", kbd([homeRow()]));
  }
  await ack;
}

async function applyPending(env, chatId, pending, text) {
  if (pending === "admin_add") {
    if (!/^\d{5,15}$/.test(text)) {
      await sendMessage(env, chatId, "ده مش ID صحيح. ابعت أرقام بس، أو /cancel للإلغاء.");
      return;
    }
    const admins = await getAdmins(env);
    if (!admins.includes(text)) admins.push(text);
    await saveAdmins(env, admins);
    await setPending(env, chatId, null);
    await sendMessage(env, chatId, `✅ اتضاف المشرف <code>${text}</code>`, kbd([homeRow()]));
    return;
  }
  if (pending.startsWith("edit:")) {
    const field = pending.slice(5);
    const cfg = await getCfg(env);
    if (field === "welcome") {
      cfg.welcome = text;
    } else if (field.startsWith("label:")) {
      cfg.labels = cfg.labels || {};
      cfg.labels[field.split(":")[1]] = text;
    }
    await saveCfg(env, cfg);
    await setPending(env, chatId, null);
    await sendMessage(env, chatId, `✅ اتحفظ «${fieldName(field)}»`, kbd([homeRow()]));
    return;
  }
  await setPending(env, chatId, null);
}

async function handleUpdate(env, update) {
  const user = (update.message || update.callback_query || {}).from;
  await trackUser(env, user);
  if (update.message) return onMessage(env, update.message);
  if (update.callback_query) return onCallback(env, update.callback_query);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET") {
      return new Response("arabic-toons bot ✅", { status: 200 });
    }
    if (request.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    if (env.WEBHOOK_SECRET) {
      const h = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (h !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
    }
    let update;
    try {
      update = await request.json();
    } catch (e) {
      return new Response("bad request", { status: 400 });
    }
    ctx.waitUntil(
      handleUpdate(env, update).catch((e) => {
        console.error("update failed", e);
      })
    );
    return new Response("ok", { status: 200 });
  },
};
