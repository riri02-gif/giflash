// Giflash: a Quiplash-style party game where every answer is a GIF.
// All game state lives in memory. When a game ends, its room is deleted,
// so finished games never take up storage.

const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const PROMPTS = require("./prompts");

const PORT = process.env.PORT || 3000;
const GIPHY_KEY = process.env.GIPHY_API_KEY || "";
const RATING = process.env.GIPHY_RATING || "pg-13"; // normal games
const ADULT_RATING = process.env.GIPHY_ADULT_RATING || "r"; // 18+ mode games
const ratingFor = (room) => (room && room.adult ? ADULT_RATING : RATING);

// Game settings (seconds)
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 8;
const ROUNDS = 3;
const MAX_TIEBREAKS = 3; // after this many tiebreakers, tied players share the win
const TIEBREAK_POINTS = 500; // per vote in a tiebreaker
const T_ANSWER = Number(process.env.T_ANSWER || 90);
const T_VOTE = Number(process.env.T_VOTE || 25);
const T_REVEAL = Number(process.env.T_REVEAL || 7);
const T_SCORES = Number(process.env.T_SCORES || 8);
const T_FINAL = Number(process.env.T_FINAL || 30);
const IDLE_LIMIT_MS = 30 * 60 * 1000; // delete rooms idle for 30 minutes
const EMPTY_LIMIT_MS = 5 * 60 * 1000; // delete rooms with nobody connected for 5 minutes

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, "public")));

/* ---------------- GIPHY search proxy (keeps your key secret) ---------------- */

// Cache results so repeated searches don't use up your GIPHY rate limit.
const gifCache = new Map(); // query -> { at, results }
const CACHE_MS = 12 * 60 * 60 * 1000; // searches are reused for 12 hours
const TRENDING_CACHE_MS = 2 * 60 * 60 * 1000; // trending refreshes every 2 hours

// GIPHY beta keys allow 100 calls per hour. Stay under it, and back off if GIPHY says we're over.
// When your production key is approved, set GIPHY_HOURLY_LIMIT to something big (like 10000) in Render.
const HOURLY_LIMIT = Number(process.env.GIPHY_HOURLY_LIMIT || 90);
const callTimes = [];
let blockedUntil = 0;

class GiphyBusy extends Error {}

async function giphyCall(endpoint, params) {
  const now = Date.now();
  while (callTimes.length && now - callTimes[0] > 60 * 60 * 1000) callTimes.shift();
  if (now < blockedUntil || callTimes.length >= HOURLY_LIMIT) throw new GiphyBusy("GIPHY hourly limit reached");
  callTimes.push(now);
  params.set("api_key", GIPHY_KEY);
  const r = await fetch(`https://api.giphy.com/v1/gifs/${endpoint}?${params}`, { signal: AbortSignal.timeout(5000) });
  if (r.status === 429) {
    blockedUntil = now + 15 * 60 * 1000;
    console.log("GIPHY rate limit hit; pausing GIPHY calls for 15 minutes.");
    throw new GiphyBusy("GIPHY rate limited");
  }
  if (!r.ok) throw new Error(`GIPHY said ${r.status}`);
  return r.json();
}
const ipHits = new Map(); // ip -> { start, count }

function rateLimited(ip) {
  const now = Date.now();
  const h = ipHits.get(ip);
  if (!h || now - h.start > 60000) {
    ipHits.set(ip, { start: now, count: 1 });
    return false;
  }
  h.count++;
  return h.count > 30;
}

function slimGif(g) {
  const img = (g.images && (g.images.fixed_width || g.images.downsized)) || {};
  const url = img.webp || img.url;
  if (!url) return null;
  return { id: String(g.id), url, w: Number(img.width) || 200, h: Number(img.height) || 200 };
}

app.get("/api/gifs", async (req, res) => {
  if (!GIPHY_KEY) return res.status(503).json({ error: "This server has no GIPHY_API_KEY set." });
  if (rateLimited(req.ip)) return res.status(429).json({ error: "Slow down a little!" });
  const q = String(req.query.q || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 50);
  const rating = ratingFor(rooms.get(String(req.query.room || "").toUpperCase()));
  const key = rating + ":" + (q || "__trending__");
  const maxAge = q ? CACHE_MS : TRENDING_CACHE_MS;
  const hit = gifCache.get(key);
  if (hit && Date.now() - hit.at < maxAge) return res.json({ results: hit.results });
  try {
    const params = new URLSearchParams({ limit: "50", rating });
    if (q) params.set("q", q);
    const data = await giphyCall(q ? "search" : "trending", params);
    const results = (data.data || []).map(slimGif).filter(Boolean);
    gifCache.set(key, { at: Date.now(), results });
    if (gifCache.size > 3000) gifCache.delete(gifCache.keys().next().value);
    res.json({ results });
  } catch (e) {
    // Out of searches for now: show older results for this search, or trending, instead of an error
    const fallback = hit || gifCache.get(rating + ":__trending__");
    if (fallback && fallback.results.length) {
      return res.json({
        results: fallback.results,
        notice: hit ? "" : "GIF search is taking a short break. Pick from these, or try a word someone already searched.",
      });
    }
    res.status(502).json({
      error: e instanceof GiphyBusy ? "GIF search is taking a short break (hourly limit). Try again in a few minutes." : "Couldn't reach GIPHY.",
    });
  }
});

/* ---------------- Image prompts (live from GIPHY) ---------------- */

// Lines shown under a GIF prompt
const IMAGE_PROMPT_LINES = [
  "Reply to this GIF with a GIF",
  "What happens next?",
  "The sequel to this GIF:",
  "Top this GIF",
  "Your face when you see this:",
];
// Searches used to find fresh meme / celebrity / viral prompt GIFs
const IMAGE_PROMPT_SEARCHES = ["meme", "reaction", "celebrity", "viral", "fail", "awkward", "shocked", "dramatic", "tiktok", "funny"];
// 18+ mode: meme-page style picture prompts and lines (GIFs use the R rating)
const ADULT_IMAGE_PROMPT_LINES = [
  "Your drunk reply to this:",
  "What happens next at the after-party?",
  "Top this (18+ edition)",
  "POV: this is you at 2 AM. Reply:",
];
const ADULT_IMAGE_PROMPT_SEARCHES = ["drunk", "hangover", "savage", "cringe", "twerk", "bad decisions", "thirsty", "meme", "party", "sassy"];
const SHARE_IMAGE_PROMPTS = Number(process.env.IMAGE_PROMPT_SHARE ?? 0.4); // about 40% of prompts are GIFs

const promptGifCache = new Map(); // source -> { at, gifs }

function slimPromptGif(g) {
  const img = (g.images && (g.images.downsized_medium || g.images.fixed_height || g.images.original)) || {};
  const url = img.url;
  if (!url) return null;
  return cleanGif({ id: String(g.id), url, w: img.width, h: img.height });
}

async function fetchPromptGifs(source, rating) {
  const cacheKey = rating + ":" + source;
  const hit = promptGifCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.gifs;
  const params = new URLSearchParams({ limit: "50", rating });
  let endpoint = "trending";
  if (source !== "__trending__") {
    endpoint = "search";
    params.set("q", source);
  }
  let data;
  try {
    data = await giphyCall(endpoint, params);
  } catch (e) {
    if (hit) return hit.gifs; // older GIFs are better than none
    throw e;
  }
  const gifs = (data.data || []).map(slimPromptGif).filter(Boolean);
  promptGifCache.set(cacheKey, { at: Date.now(), gifs });
  return gifs;
}

// Pick `count` fresh GIFs for prompts. Returns fewer (or none) if GIPHY is unavailable.
async function pickPromptGifs(room, count) {
  if (!GIPHY_KEY || count <= 0) return [];
  // Start with trending, and only look up more searches if we still need GIFs
  const searches = room.adult ? ADULT_IMAGE_PROMPT_SEARCHES : IMAGE_PROMPT_SEARCHES;
  const sources = room.adult ? shuffle(searches) : ["__trending__", ...shuffle(searches)];
  let all = [];
  for (const src of sources) {
    const unused = new Set(all.filter((g) => !room.usedPromptGifs.has(g.id)).map((g) => g.id));
    if (unused.size >= count * 2) break;
    try {
      all = all.concat(await fetchPromptGifs(src, ratingFor(room)));
    } catch (e) {
      console.log("Couldn't load prompt GIFs:", e.message);
      break;
    }
  }
  const seen = new Set();
  const fresh = shuffle(all).filter((g) => {
    if (seen.has(g.id) || room.usedPromptGifs.has(g.id)) return false;
    seen.add(g.id);
    return true;
  });
  const picked = fresh.slice(0, count);
  picked.forEach((g) => room.usedPromptGifs.add(g.id));
  return picked;
}

/* ---------------- Rooms ---------------- */

const rooms = new Map(); // code -> room

function makeCode() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  let code;
  do {
    code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function cleanName(n) {
  return String(n || "").replace(/\s+/g, " ").trim().slice(0, 14);
}

function cleanGif(g) {
  if (!g || typeof g !== "object") return null;
  const id = String(g.id || "").slice(0, 64);
  let url;
  try {
    url = new URL(String(g.url || ""));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !/(^|\.)giphy\.com$/.test(url.hostname)) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const w = Math.min(Math.max(parseInt(g.w) || 200, 1), 2000);
  const h = Math.min(Math.max(parseInt(g.h) || 200, 1), 2000);
  return { id, url: url.toString(), w, h };
}

function touch(room) {
  room.lastActivity = Date.now();
}

function connectedPlayers(room) {
  return [...room.players.values()].filter((p) => p.connected);
}

function setTimer(room, seconds, fn) {
  clearTimeout(room.timer);
  room.deadline = Date.now() + seconds * 1000;
  room.phaseMs = seconds * 1000;
  room.timer = setTimeout(fn, seconds * 1000);
}

function deleteRoom(room, reason) {
  clearTimeout(room.timer);
  for (const p of room.players.values()) {
    if (p.socketId) {
      io.to(p.socketId).emit("closed", { reason });
      const s = io.sockets.sockets.get(p.socketId);
      if (s) {
        s.leave(room.code);
        s.data.code = null;
      }
    }
  }
  rooms.delete(room.code);
}

/* ---------------- What each phone sees ---------------- */

function view(room, pid) {
  const me = room.players.get(pid);
  const base = {
    code: room.code,
    me: pid,
    vip: room.vip,
    adult: room.adult,
    phase: room.phase,
    round: room.round,
    rounds: ROUNDS,
    msTotal: room.phaseMs || 1,
    msLeft: room.deadline ? Math.max(0, room.deadline - Date.now()) : 0,
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      connected: p.connected,
    })),
  };
  if (room.phase === "answer") {
    base.myPrompts = room.prompts
      .filter((pr) => pr.authors.includes(pid))
      .map((pr) => ({ id: pr.id, text: pr.text, image: pr.image || null, done: !!pr.answers[pid] }));
    base.done = [...room.players.values()]
      .filter((p) => room.prompts.every((pr) => !pr.authors.includes(p.id) || pr.answers[p.id]))
      .map((p) => p.id);
  }
  if (room.phase === "vote" || room.phase === "reveal") {
    const pr = room.prompts[room.voteIndex];
    const [a, b] = pr.authors;
    base.matchup = {
      n: room.voteIndex + 1,
      of: room.prompts.length,
      text: pr.text,
      image: pr.image || null,
      gifs: [pr.answers[a] || null, pr.answers[b] || null],
      canVote: room.phase === "vote" && !pr.authors.includes(pid) && !!me,
      myVote: pr.votes[pid] ?? null,
      votedCount: Object.keys(pr.votes).length,
      voterTotal: connectedPlayers(room).filter((p) => !pr.authors.includes(p.id)).length,
    };
    if (room.phase === "reveal") base.matchup.result = pr.result;
  }
  base.tiebreak = !!room.tiebreak;
  if (room.phase === "tie") base.tied = room.tied.map((id) => room.players.get(id)?.name || "?");
  if (room.phase === "final") base.winners = (room.winners || []).map((id) => room.players.get(id)?.name || "?");
  if (room.phase === "tbVote" || room.phase === "tbReveal") {
    const pr = room.prompts[0];
    base.tb = {
      id: pr.id,
      text: pr.text,
      gifs: pr.order.map((a) => pr.answers[a]),
      mine: pr.order.indexOf(pid),
      myVote: pr.votes[pid] !== undefined ? pr.order.indexOf(pr.votes[pid]) : null,
      votedCount: Object.keys(pr.votes).length,
      voterTotal: connectedPlayers(room).length,
      result: room.phase === "tbReveal" ? pr.result : null,
    };
  }
  if (room.phase === "scores" || room.phase === "final" || room.phase === "tie") {
    base.board = [...room.players.values()]
      .map((p) => ({ id: p.id, name: p.name, score: p.score }))
      .sort((x, y) => y.score - x.score);
  }
  return base;
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (p.socketId && p.connected) io.to(p.socketId).emit("state", view(room, p.id));
  }
}

/* ---------------- Game flow ---------------- */

async function startRound(room) {
  if (room.loadingRound) return;
  room.loadingRound = true;
  room.round++;
  const order = shuffle([...room.players.keys()]);
  const n = order.length;
  // In 18+ mode about half the text prompts come from the adult list
  const take = (list, k) => {
    let pool = list.filter((t) => !room.usedPrompts.has(t));
    if (pool.length < k) pool = list.slice();
    return shuffle(pool).slice(0, k);
  };
  const adultCount = room.adult ? Math.ceil(n / 2) : 0;
  const texts = shuffle([...take(PROMPTS.adult, adultCount), ...take(PROMPTS.clean, n - adultCount)]);
  // Swap some text prompts for GIF prompts
  const wantImages = Math.round(n * SHARE_IMAGE_PROMPTS);
  clearTimeout(room.timer);
  const gifs = await pickPromptGifs(room, wantImages);
  room.loadingRound = false;
  if (!rooms.has(room.code)) return; // room closed while we were loading
  const lines = room.adult
    ? [...shuffle(ADULT_IMAGE_PROMPT_LINES), ...shuffle(IMAGE_PROMPT_LINES)]
    : shuffle(IMAGE_PROMPT_LINES);
  const slots = shuffle([...Array(n).keys()]).slice(0, gifs.length);
  const images = new Array(n).fill(null);
  slots.forEach((slot, i) => {
    images[slot] = gifs[i];
    texts[slot] = lines[i % lines.length];
  });
  texts.forEach((t, k) => { if (!images[k]) room.usedPrompts.add(t); });
  // Every prompt goes to two players; every player gets two prompts.
  room.prompts = texts.map((text, k) => ({
    id: `${room.round}-${k}`,
    text,
    image: images[k],
    authors: [order[k], order[(k + 1) % n]],
    answers: {},
    votes: {},
    result: null,
  }));
  room.phase = "answer";
  setTimer(room, T_ANSWER, () => startVoting(room));
  broadcast(room);
}

function allAnswered(room) {
  return room.prompts.every((pr) =>
    pr.authors.every((a) => pr.answers[a] || !room.players.get(a)?.connected)
  );
}

function startVoting(room) {
  if (room.tiebreak) return startTiebreakVote(room);
  room.voteIndex = -1;
  nextMatchup(room);
}

function nextMatchup(room) {
  room.voteIndex++;
  // Skip prompts where nobody answered
  while (room.voteIndex < room.prompts.length) {
    const pr = room.prompts[room.voteIndex];
    if (pr.authors.some((a) => pr.answers[a])) break;
    room.voteIndex++;
  }
  if (room.voteIndex >= room.prompts.length) return showScores(room);
  const pr = room.prompts[room.voteIndex];
  const [a, b] = pr.authors;
  // Only one answer, or the same GIF twice: no vote needed
  if (!pr.answers[a] || !pr.answers[b] || pr.answers[a].id === pr.answers[b].id) {
    return reveal(room);
  }
  room.phase = "vote";
  setTimer(room, T_VOTE, () => reveal(room));
  broadcast(room);
}

function eligibleVoters(room, pr) {
  return connectedPlayers(room).filter((p) => !pr.authors.includes(p.id));
}

function reveal(room) {
  const pr = room.prompts[room.voteIndex];
  const mult = room.round;
  const [a, b] = pr.authors;
  const pts = [0, 0];
  const votes = [0, 0];
  let tag = null;
  if (pr.answers[a] && pr.answers[b] && pr.answers[a].id === pr.answers[b].id) {
    tag = "JINX! Same GIF";
  } else if (!pr.answers[a] || !pr.answers[b]) {
    const winner = pr.answers[a] ? 0 : 1;
    pts[winner] = 500 * mult;
    tag = "No answer from the other player";
  } else {
    for (const v of Object.values(pr.votes)) votes[v]++;
    const total = votes[0] + votes[1];
    if (total > 0) {
      for (const i of [0, 1]) pts[i] = Math.round((votes[i] / total) * 1000 * mult);
      const sweep = votes[0] === total ? 0 : votes[1] === total ? 1 : -1;
      if (sweep >= 0 && total > 1) {
        pts[sweep] += 250 * mult;
        tag = "CLEAN SWEEP!";
      }
    }
  }
  [a, b].forEach((id, i) => {
    const p = room.players.get(id);
    if (p) p.score += pts[i];
  });
  pr.result = {
    names: [a, b].map((id) => room.players.get(id)?.name || "?"),
    votes,
    pts,
    tag,
  };
  room.phase = "reveal";
  setTimer(room, T_REVEAL, () => nextMatchup(room));
  broadcast(room);
}

function showScores(room) {
  if (room.round >= ROUNDS) {
    checkForTie(room);
    return;
  } else {
    room.phase = "scores";
    setTimer(room, T_SCORES, () => startRound(room));
  }
  broadcast(room);
}

/* ---------------- Tiebreakers ---------------- */

function leaders(room) {
  const ps = [...room.players.values()];
  const top = Math.max(...ps.map((p) => p.score));
  return ps.filter((p) => p.score === top).map((p) => p.id);
}

// End of the game: if first place is tied, play a tiebreaker. Otherwise show the winner.
function checkForTie(room) {
  room.tiebreak = false;
  const lead = leaders(room);
  if (lead.length >= 2 && room.tiebreaks < MAX_TIEBREAKS && lead.some((id) => room.players.get(id).connected)) {
    room.tied = lead;
    room.phase = "tie";
    setTimer(room, T_SCORES, () => startTiebreak(room));
    broadcast(room);
    return;
  }
  room.winners = lead;
  room.phase = "final";
  // After the final leaderboard, the room is deleted and phones go back to the menu.
  setTimer(room, T_FINAL, () => deleteRoom(room, "Thanks for playing!"));
  broadcast(room);
}

// The tied players all answer one prompt; everyone votes.
function startTiebreak(room) {
  room.tiebreaks++;
  room.tiebreak = true;
  const list = room.adult && Math.random() < 0.5 ? PROMPTS.adult : PROMPTS.clean;
  let options = list.filter((t) => !room.usedPrompts.has(t));
  if (!options.length) options = list;
  const text = shuffle(options)[0];
  room.usedPrompts.add(text);
  room.prompts = [{
    id: `tb${room.tiebreaks}`,
    text,
    image: null,
    authors: room.tied.slice(),
    answers: {},
    votes: {},
    order: [],
    result: null,
  }];
  room.phase = "answer";
  setTimer(room, T_ANSWER, () => startVoting(room));
  broadcast(room);
}

function startTiebreakVote(room) {
  const pr = room.prompts[0];
  pr.order = shuffle(pr.authors.filter((a) => pr.answers[a])); // anonymous order
  if (pr.order.length <= 1) return tiebreakReveal(room);
  room.phase = "tbVote";
  setTimer(room, T_VOTE, () => tiebreakReveal(room));
  broadcast(room);
}

function tiebreakReveal(room) {
  const pr = room.prompts[0];
  const votes = pr.order.map((a) => Object.values(pr.votes).filter((v) => v === a).length);
  const pts = votes.map((v) => v * TIEBREAK_POINTS);
  if (pr.order.length === 1) pts[0] = TIEBREAK_POINTS; // only one tied player answered
  pr.order.forEach((a, i) => {
    const p = room.players.get(a);
    if (p) p.score += pts[i];
  });
  pr.result = { names: pr.order.map((a) => room.players.get(a)?.name || "?"), votes, pts };
  room.phase = "tbReveal";
  setTimer(room, T_REVEAL + 3, () => checkForTie(room));
  broadcast(room);
}

/* ---------------- Sockets ---------------- */

io.on("connection", (socket) => {
  const reply = (cb, data) => typeof cb === "function" && cb(data);

  function attach(room, pid) {
    socket.join(room.code);
    socket.data.code = room.code;
    socket.data.pid = pid;
    const p = room.players.get(pid);
    p.socketId = socket.id;
    p.connected = true;
    touch(room);
    broadcast(room);
  }

  socket.on("create", ({ name, pid } = {}, cb) => {
    name = cleanName(name);
    pid = String(pid || "").slice(0, 40);
    if (!name) return reply(cb, { error: "Enter your name." });
    if (!pid) return reply(cb, { error: "Missing player id." });
    const room = {
      code: makeCode(),
      players: new Map(),
      vip: pid,
      phase: "lobby",
      round: 0,
      prompts: [],
      usedPrompts: new Set(),
      usedPromptGifs: new Set(),
      adult: false,
      tiebreak: false,
      tiebreaks: 0,
      tied: [],
      winners: null,
      loadingRound: false,
      voteIndex: -1,
      deadline: 0,
      timer: null,
      lastActivity: Date.now(),
      emptySince: null,
    };
    rooms.set(room.code, room);
    room.players.set(pid, { id: pid, name, score: 0, connected: true, socketId: socket.id });
    attach(room, pid);
    reply(cb, { ok: true, code: room.code });
  });

  socket.on("join", ({ code, name, pid } = {}, cb) => {
    code = String(code || "").toUpperCase().trim();
    name = cleanName(name);
    pid = String(pid || "").slice(0, 40);
    const room = rooms.get(code);
    if (!room) return reply(cb, { error: "No room with that code." });
    const existing = room.players.get(pid);
    if (existing) {
      // Rejoining (refreshed the page or lost signal)
      attach(room, pid);
      return reply(cb, { ok: true, code });
    }
    if (!name) return reply(cb, { error: "Enter your name." });
    if (room.phase !== "lobby") return reply(cb, { error: "That game already started." });
    if (room.players.size >= MAX_PLAYERS) return reply(cb, { error: "That room is full." });
    if ([...room.players.values()].some((p) => p.name.toLowerCase() === name.toLowerCase()))
      return reply(cb, { error: "Someone already has that name." });
    room.players.set(pid, { id: pid, name, score: 0, connected: true, socketId: socket.id });
    attach(room, pid);
    reply(cb, { ok: true, code });
  });

  function myRoom() {
    const room = rooms.get(socket.data.code);
    if (!room || !room.players.has(socket.data.pid)) return null;
    touch(room);
    return room;
  }

  socket.on("setAdult", ({ on } = {}) => {
    const room = myRoom();
    if (!room || room.vip !== socket.data.pid || room.phase !== "lobby") return;
    room.adult = !!on;
    broadcast(room);
  });

  socket.on("start", (_, cb) => {
    const room = myRoom();
    if (!room) return;
    if (room.vip !== socket.data.pid || room.phase !== "lobby") return;
    if (room.players.size < MIN_PLAYERS) return reply(cb, { error: `Need at least ${MIN_PLAYERS} players.` });
    startRound(room);
  });

  socket.on("answer", ({ promptId, gif } = {}, cb) => {
    const room = myRoom();
    if (!room || room.phase !== "answer") return;
    const pid = socket.data.pid;
    const pr = room.prompts.find((x) => x.id === promptId);
    const clean = cleanGif(gif);
    if (!pr || !pr.authors.includes(pid) || pr.answers[pid] || !clean) return reply(cb, { error: "Couldn't save that answer." });
    pr.answers[pid] = clean;
    reply(cb, { ok: true });
    if (allAnswered(room)) startVoting(room);
    else broadcast(room);
  });

  socket.on("vote", ({ choice } = {}) => {
    const room = myRoom();
    if (!room || room.phase !== "vote") return;
    const pid = socket.data.pid;
    const pr = room.prompts[room.voteIndex];
    if (pr.authors.includes(pid) || pr.votes[pid] !== undefined) return;
    if (choice !== 0 && choice !== 1) return;
    pr.votes[pid] = choice;
    const voters = eligibleVoters(room, pr);
    if (voters.every((p) => pr.votes[p.id] !== undefined)) reveal(room);
    else broadcast(room);
  });

  socket.on("tbVote", ({ index } = {}) => {
    const room = myRoom();
    if (!room || room.phase !== "tbVote") return;
    const pid = socket.data.pid;
    const pr = room.prompts[0];
    const target = pr.order[index];
    if (!target || target === pid || pr.votes[pid] !== undefined) return;
    pr.votes[pid] = target;
    if (connectedPlayers(room).every((p) => pr.votes[p.id] !== undefined)) tiebreakReveal(room);
    else broadcast(room);
  });

  socket.on("leave", () => {
    const room = myRoom();
    if (!room) return;
    const pid = socket.data.pid;
    socket.leave(room.code);
    socket.data.code = null;
    if (room.phase === "lobby" || room.phase === "final") {
      room.players.delete(pid);
      if (room.players.size === 0) return deleteRoom(room, "Room closed.");
      if (room.vip === pid) room.vip = room.players.keys().next().value;
    } else {
      room.players.get(pid).connected = false;
    }
    broadcast(room);
  });

  socket.on("disconnect", () => {
    const room = rooms.get(socket.data.code);
    if (!room) return;
    const p = room.players.get(socket.data.pid);
    if (p && p.socketId === socket.id) {
      p.connected = false;
      if (room.phase === "lobby") {
        room.players.delete(p.id);
        if (room.players.size === 0) return deleteRoom(room, "Room closed.");
        if (room.vip === p.id) room.vip = room.players.keys().next().value;
      }
      // If everyone left has already answered/voted, move on
      if (room.phase === "answer" && allAnswered(room)) startVoting(room);
      broadcast(room);
    }
  });
});

// Cleanup: remove abandoned rooms so nothing piles up
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const anyone = connectedPlayers(room).length > 0;
    if (!anyone && room.emptySince === null) room.emptySince = now;
    if (anyone) room.emptySince = null;
    if (now - room.lastActivity > IDLE_LIMIT_MS || (room.emptySince && now - room.emptySince > EMPTY_LIMIT_MS)) {
      deleteRoom(room, "Room closed for inactivity.");
    }
  }
}, 60 * 1000);

app.get("/health", (_, res) => res.json({ ok: true, rooms: rooms.size }));

server.listen(PORT, () => {
  console.log(`Giflash running on http://localhost:${PORT}`);
  if (!GIPHY_KEY) console.log("Warning: GIPHY_API_KEY is not set, so GIF search won't work.");
});

module.exports = { server, rooms };
