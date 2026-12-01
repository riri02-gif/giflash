{
  const $ = (id) => document.getElementById(id);
  const socket = io();

  // A random id for this phone, so a refresh puts you back in your game
  let pid;
  try {
    pid = localStorage.getItem("giflash-pid");
    if (!pid) {
      pid = Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem("giflash-pid", pid);
    }
    $("nameIn").value = localStorage.getItem("giflash-name") || "";
  } catch {
    pid = Math.random().toString(36).slice(2);
  }

  let state = null;
  let deadline = 0;
  let currentPromptId = null;
  let selectedGif = null;

  /* ---------- helpers ---------- */
  function show(id) {
    for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== id;
  }
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast.t);
    toast.t = setTimeout(() => t.classList.remove("show"), 2800);
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // Story-ring avatar: gradient ring around a colored circle with the first letter
  function avatar(name) {
    const ring = el("div", "ring");
    const av = el("div", "av", (name || "?").trim().charAt(0).toUpperCase());
    let h = 0;
    for (const ch of name || "") h = (h * 31 + ch.charCodeAt(0)) % 360;
    av.style.background = `hsl(${h} 55% 38%)`;
    ring.append(av);
    return ring;
  }
  function playerItem(p, extra) {
    const li = el("li");
    li.append(avatar(p.name), el("span", "nm", p.name));
    if (extra) li.append(el("span", "done-mark", extra));
    return li;
  }
  function setPromptImg(img, image) {
    const url = image ? safeUrl(image.url) : "";
    img.hidden = !url;
    if (url && img.getAttribute("src") !== url) img.src = url;
    if (!url) img.removeAttribute("src");
  }
  function safeUrl(u) {
    return typeof u === "string" && u.startsWith("https://") ? u : "";
  }
  function nameOf(id) {
    return state?.players.find((p) => p.id === id)?.name || "?";
  }
  function saveRoom(code) {
    try { sessionStorage.setItem("giflash-room", code || ""); } catch {}
  }
  function goMenu(msg) {
    state = null;
    currentPromptId = null;
    saveRoom("");
    $("roomTag").hidden = true;
    $("adultTag").hidden = true;
    $("timer").hidden = true;
    $("timerNum").hidden = true;
    show("s-menu");
    if (msg) toast(msg);
  }

  /* ---------- menu ---------- */
  function rememberName() {
    try { localStorage.setItem("giflash-name", $("nameIn").value.trim()); } catch {}
  }
  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = $("codeIn").value.trim().toUpperCase();
    if (code.length !== 4) return ($("menuErr").textContent = "Room codes are 4 letters.");
    rememberName();
    socket.emit("join", { code, name: $("nameIn").value, pid }, (r) => {
      if (r?.error) $("menuErr").textContent = r.error;
      else { $("menuErr").textContent = ""; saveRoom(r.code); }
    });
  });
  $("createBtn").addEventListener("click", () => {
    if (!$("nameIn").value.trim()) return ($("menuErr").textContent = "Enter your name first.");
    rememberName();
    socket.emit("create", { name: $("nameIn").value, pid }, (r) => {
      if (r?.error) $("menuErr").textContent = r.error;
      else { $("menuErr").textContent = ""; saveRoom(r.code); }
    });
  });
  for (const b of document.querySelectorAll("[data-leave]")) {
    b.addEventListener("click", () => {
      socket.emit("leave");
      goMenu();
    });
  }
  $("adultToggle").addEventListener("change", (e) => {
    socket.emit("setAdult", { on: e.target.checked });
  });
  $("startBtn").addEventListener("click", () => {
    socket.emit("start", null, (r) => {
      if (r?.error) $("lobbyErr").textContent = r.error;
    });
  });

  /* ---------- GIF picker ---------- */
  async function searchGifs(q) {
    const grid = $("gifGrid");
    grid.replaceChildren(el("p", "empty", "Loading GIFs…"));
    try {
      const r = await fetch("/api/gifs?q=" + encodeURIComponent(q || "") + "&room=" + encodeURIComponent(state?.code || ""));
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "Search failed");
      grid.replaceChildren();
      if (data.notice) grid.append(el("p", "notice", data.notice));
      if (!data.results.length) return grid.append(el("p", "empty", "No GIFs found. Try other words."));
      for (const g of data.results) {
        const url = safeUrl(g.url);
        if (!url) continue;
        const b = el("button");
        b.type = "button";
        const img = el("img");
        img.src = url;
        img.alt = "GIF option";
        img.loading = "lazy";
        img.width = g.w;
        img.height = g.h;
        b.append(img);
        b.addEventListener("click", () => {
          for (const x of grid.querySelectorAll(".sel")) x.classList.remove("sel");
          b.classList.add("sel");
          selectedGif = g;
          $("lockBtn").disabled = false;
          $("lockBtn").textContent = "Lock it in";
        });
        grid.append(b);
      }
    } catch (err) {
      grid.replaceChildren(el("p", "empty", String(err.message || err)));
    }
  }
  $("searchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    $("searchIn").blur();
    searchGifs($("searchIn").value.trim());
  });
  $("lockBtn").addEventListener("click", () => {
    if (!selectedGif || !currentPromptId) return;
    $("lockBtn").disabled = true;
    socket.emit("answer", { promptId: currentPromptId, gif: selectedGif }, (r) => {
      if (r?.error) {
        toast(r.error);
        $("lockBtn").disabled = false;
      }
    });
  });

  function renderAnswer() {
    const mine = state.myPrompts || [];
    const next = mine.find((p) => !p.done);
    if (next) {
      $("answerBox").hidden = false;
      $("answerWait").hidden = true;
      if (next.id !== currentPromptId) {
        currentPromptId = next.id;
        selectedGif = null;
        $("answerCount").textContent = state.tiebreak
          ? "Tiebreaker! Pick your best GIF"
          : `Round ${state.round} · prompt ${mine.indexOf(next) + 1} of ${mine.length}`;
        $("answerPrompt").textContent = next.text;
        setPromptImg($("answerImg"), next.image);
        $("searchIn").value = "";
        $("lockBtn").disabled = true;
        $("lockBtn").textContent = "Pick a GIF";
        searchGifs("");
        window.scrollTo(0, 0);
      }
    } else {
      currentPromptId = null;
      $("answerBox").hidden = true;
      $("answerWait").hidden = false;
      $("answerWaitTitle").textContent = state.tiebreak && !mine.length
        ? "Tiebreaker! The tied players are picking their GIFs…"
        : "Done! Waiting for everyone else…";
      const list = $("doneList");
      list.replaceChildren();
      for (const p of state.players) {
        const done = state.done.includes(p.id);
        const li = playerItem(p, done ? "Done ✓" : "Picking…");
        if (!done) li.classList.add("wait");
        if (!p.connected) li.classList.add("off");
        list.append(li);
      }
    }
  }

  /* ---------- voting ---------- */
  for (const c of document.querySelectorAll(".choice")) {
    c.addEventListener("click", () => {
      if (!state?.matchup?.canVote || state.matchup.myVote !== null) return;
      const choice = Number(c.dataset.choice);
      socket.emit("vote", { choice });
      c.classList.add("picked");
      for (const x of document.querySelectorAll(".choice")) x.disabled = true;
      $("voteNote").textContent = "Vote locked in!";
    });
  }

  // Big banner at the top of voting screens: VOTE! / Voted / Your GIF is up
  let lastBannerMode = "";
  function setBanner(screenId, mode, voted, total) {
    const b = document.querySelector(`#${screenId} .banner`);
    b.hidden = mode === "hide";
    if (b.hidden) return;
    const text = {
      vote: ["VOTE!", "Tap the GIF you think is funnier"],
      voted: ["VOTED ✓", "Waiting for everyone else…"],
      yours: ["YOUR GIF IS UP 👀", "You can't vote on this one. Sit tight!"],
    }[mode];
    b.className = "banner " + mode;
    b.querySelector(".banner-big").textContent = text[0];
    b.querySelector(".banner-sub").textContent = text[1];
    b.querySelector(".banner-count").textContent = `${voted} of ${total} ${total === 1 ? "vote" : "votes"} in`;
    const dots = b.querySelector(".dots");
    dots.replaceChildren(...Array.from({ length: total }, (_, i) => el("span", i < voted ? "on" : "")));
    if (mode === "vote" && lastBannerMode !== "vote") {
      try { navigator.vibrate?.(120); } catch (e) {}
    }
    lastBannerMode = mode;
  }

  function renderVote() {
    const m = state.matchup;
    $("voteCount").textContent = `Round ${state.round} · matchup ${m.n} of ${m.of}`;
    $("votePrompt").textContent = m.text;
    setPromptImg($("voteImg"), m.image);
    const reveal = state.phase === "reveal";
    document.querySelectorAll(".choice").forEach((c, i) => {
      const g = m.gifs[i];
      const img = c.querySelector("img");
      const url = g ? safeUrl(g.url) : "";
      if (img.getAttribute("src") !== url) {
        if (url) img.src = url;
        else img.removeAttribute("src");
      }
      c.classList.toggle("blank", !url);
      c.classList.toggle("picked", m.myVote === i);
      c.disabled = reveal || !m.canVote || m.myVote !== null;
      const res = c.querySelector(".res");
      res.replaceChildren();
      res.classList.toggle("show", reveal);
      c.classList.remove("dim");
      if (reveal && m.result) {
        const r = m.result;
        res.append(el("span", "", `${r.names[i]} · ♥ ${r.votes[i]}`));
        res.append(el("span", "pts", `+${r.pts[i]}`));
        if (r.pts[i] < r.pts[1 - i]) c.classList.add("dim");
      }
    });
    $("voteNote").textContent = "";
    setBanner("s-vote", reveal ? "hide" : !m.canVote ? "yours" : m.myVote === null ? "vote" : "voted", m.votedCount, m.voterTotal);
    $("voteTag").textContent = reveal && m.result?.tag ? m.result.tag : "";
  }

  /* ---------- tiebreaker vote ---------- */
  let tbKey = "";
  function renderTb() {
    const t = state.tb;
    const reveal = state.phase === "tbReveal";
    $("tbPrompt").textContent = t.text;
    const box = $("tbChoices");
    const key = t.id + ":" + t.gifs.length;
    if (key !== tbKey) {
      tbKey = key;
      box.replaceChildren();
      t.gifs.forEach((g, i) => {
        const b = el("button", "choice");
        b.type = "button";
        const img = el("img");
        img.alt = "Tiebreaker answer";
        const url = g ? safeUrl(g.url) : "";
        if (url) img.src = url;
        else b.classList.add("blank");
        b.append(img, el("div", "res"));
        b.addEventListener("click", () => {
          if (state.phase !== "tbVote" || state.tb.myVote !== null || i === state.tb.mine) return;
          socket.emit("tbVote", { index: i });
          b.classList.add("picked");
          for (const x of box.children) x.disabled = true;
          $("tbNote").textContent = "Vote locked in!";
        });
        box.append(b);
      });
    }
    const best = t.result ? Math.max(...t.result.pts) : 0;
    [...box.children].forEach((b, i) => {
      b.disabled = reveal || t.myVote !== null || i === t.mine;
      b.classList.toggle("picked", t.myVote === i);
      b.classList.toggle("dim", reveal && !!t.result && t.result.pts[i] < best);
      const res = b.querySelector(".res");
      res.replaceChildren();
      res.classList.toggle("show", reveal || i === t.mine);
      if (reveal && t.result) {
        res.append(el("span", "", `${t.result.names[i]} · ♥ ${t.result.votes[i]}`), el("span", "pts", `+${t.result.pts[i]}`));
      } else if (i === t.mine) {
        res.append(el("span", "", "Your GIF"));
      }
    });
    $("tbNote").textContent = !reveal && t.myVote === null && t.mine >= 0 ? "Vote for a GIF that isn't yours." : "";
    setBanner("s-tb", reveal ? "hide" : t.myVote === null ? "vote" : "voted", t.votedCount, t.voterTotal);
  }

  /* ---------- scores ---------- */
  function renderScores() {
    const final = state.phase === "final";
    const tie = state.phase === "tie";
    const w = state.winners || [];
    $("scoreTitle").textContent = tie
      ? "It's a tie! 😱"
      : final
        ? (w.length > 1 ? `${w.join(" & ")} share the win! 🏆` : `${w[0] || state.board[0]?.name} wins! 🏆`)
        : `Scores after round ${state.round}`;
    const board = $("board");
    board.replaceChildren();
    for (const p of state.board) {
      const li = el("li");
      li.append(
        el("span", "rk", String(board.children.length + 1)),
        avatar(p.name),
        el("span", "nm", p.name + (p.id === state.me ? " (you)" : "")),
        el("span", "sc", p.score.toLocaleString())
      );
      board.append(li);
    }
    $("scoreNote").textContent = tie
      ? `Tiebreaker: ${state.tied.join(" vs ")}. They each pick a GIF, and everyone votes.`
      : final
      ? "Room closes in a few seconds, and everyone goes back to the menu."
      : `Round ${state.round + 1} is worth ${state.round + 1}× points!`;
    $("menuBtn").hidden = !final;
  }

  /* ---------- lobby ---------- */
  function renderLobby() {
    $("lobbyCode").textContent = state.code;
    const list = $("lobbyList");
    list.replaceChildren();
    for (const p of state.players) {
      const li = playerItem(p);
      if (p.id === state.vip) li.classList.add("vip");
      if (p.id === state.me) li.classList.add("me");
      list.append(li);
    }
    const isVip = state.vip === state.me;
    $("adultRow").hidden = !isVip;
    $("adultToggle").checked = !!state.adult;
    $("adultNote").hidden = isVip || !state.adult;
    $("startBtn").hidden = !isVip;
    $("startBtn").disabled = state.players.length < 3;
    $("startBtn").textContent = state.players.length < 3 ? `Need ${3 - state.players.length} more` : "Everybody's in, start!";
    $("lobbyWait").hidden = isVip;
  }

  /* ---------- state from server ---------- */
  socket.on("state", (s) => {
    const prevPhase = state?.phase;
    state = s;
    deadline = Date.now() + s.msLeft;
    $("roomTag").hidden = false;
    $("roomTag").textContent = s.code;
    $("adultTag").hidden = !s.adult;
    $("timer").hidden = s.phase === "lobby";
    $("timerNum").hidden = s.phase === "lobby";
    $("lobbyErr").textContent = "";
    if (s.phase === "lobby") { show("s-lobby"); renderLobby(); }
    else if (s.phase === "answer") { show("s-answer"); renderAnswer(); }
    else if (s.phase === "vote" || s.phase === "reveal") { show("s-vote"); renderVote(); }
    else if (s.phase === "tbVote" || s.phase === "tbReveal") { show("s-tb"); renderTb(); }
    else { show("s-scores"); renderScores(); }
    if (prevPhase !== s.phase && s.phase !== "answer") window.scrollTo(0, 0);
  });

  socket.on("closed", ({ reason }) => goMenu(reason));

  // Rejoin after a refresh or a dropped connection
  socket.on("connect", () => {
    let code = "";
    try { code = sessionStorage.getItem("giflash-room") || ""; } catch {}
    if (code) {
      socket.emit("join", { code, pid, name: $("nameIn").value }, (r) => {
        if (r?.error) goMenu();
      });
    }
  });

  // Timer bar
  setInterval(() => {
    if (!state || state.phase === "lobby") return;
    const left = Math.max(0, deadline - Date.now());
    $("timerBar").style.width = Math.min(100, (left / state.msTotal) * 100) + "%";
    $("timerNum").textContent = Math.ceil(left / 1000);
  }, 250);
}
