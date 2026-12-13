/*
 * AI 비서실 대시보드 (GitHub Pages 정적 페이지)
 * - Google 로그인 게이트: 세션 토큰은 sessionStorage 에만 둔다(탭을 닫으면 사라짐)
 * - 401 이 오면 즉시 로그아웃
 * - 25초 폴링으로 회의록·채팅방 갱신
 */
(() => {
  "use strict";

  const CFG = window.AI_OFFICE_CONFIG || {};
  const SESSION_KEY = "ai_office_session";
  const PREFS_KEY = "ai_office_prefs";
  const POLL_MS = Number(CFG.POLL_INTERVAL_MS) > 4000 ? Number(CFG.POLL_INTERVAL_MS) : 25000;

  const AGENTS = {
    pickle: { label: "피클", emoji: "🥒" },
    muse: { label: "메타 뮤즈", emoji: "🎭" },
    gemini: { label: "제미나이", emoji: "✨" },
    claude_duet: { label: "클로드 듀엣", emoji: "🎻" },
    // 비상 호출 전용 — 평소 회의엔 끼지 않고 @인스팅트 로 부를 때만 들어온다.
    instinct: { label: "인스팅트", emoji: "🛎️", emergency: true },
  };
  const TARGETS = ["muse", "gemini", "claude_duet", "instinct"];

  const MENTION_RE =
    /@\s*(피클|뮤즈|메타\s?뮤즈|제미나이|제미니|클로드\s?듀엣|클로드|듀엣|인스팅트|pickle|muse|gemini|claude\s?duet|claude|duet|instinct)/gi;

  const state = {
    session: null,
    feed: { messages: [], pending: [], meetings: [] },
    prefs: { targets: ["muse"], turns: Number(CFG.DEFAULT_MEETING_TURNS) || 4 },
    timer: null,
    acked: new Set(),
    pollBusy: false,
    failures: 0,
    lastSeq: 0,
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ---------------------------------------------------------------- 설정 확인
  function missingConfig() {
    const problems = [];
    if (!CFG.GOOGLE_CLIENT_ID || CFG.GOOGLE_CLIENT_ID.includes("YOUR_GOOGLE_CLIENT_ID")) {
      problems.push("GOOGLE_CLIENT_ID");
    }
    if (!CFG.RELAY_URL || CFG.RELAY_URL.includes("YOUR-RELAY")) {
      problems.push("RELAY_URL");
    }
    return problems;
  }

  const relayUrl = () => String(CFG.RELAY_URL || "").replace(/\/+$/, "");

  // ---------------------------------------------------------------- 세션
  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed.token || !parsed.exp || parsed.exp * 1000 <= Date.now()) {
        sessionStorage.removeItem(SESSION_KEY);
        return null;
      }
      return parsed;
    } catch (error) {
      sessionStorage.removeItem(SESSION_KEY);
      return null;
    }
  }

  function saveSession(session) {
    state.session = session;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  }

  function clearSession(reason) {
    state.session = null;
    sessionStorage.removeItem(SESSION_KEY);
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    showLogin(reason);
  }

  function loadPrefs() {
    try {
      const raw = sessionStorage.getItem(PREFS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.targets)) state.prefs.targets = parsed.targets.filter((t) => TARGETS.includes(t));
      if ([1, 4, 6, 8].includes(Number(parsed.turns))) state.prefs.turns = Number(parsed.turns);
    } catch (error) {
      /* 무시: 기본값 유지 */
    }
  }

  function savePrefs() {
    sessionStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
  }

  // ---------------------------------------------------------------- API
  async function api(path, options = {}) {
    if (!state.session) throw new Error("로그인이 필요합니다.");
    const response = await fetch(relayUrl() + path, {
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + state.session.token,
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });

    if (response.status === 401) {
      clearSession("세션이 만료되었습니다. 다시 로그인하세요.");
      throw new Error("세션 만료");
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      payload = null;
    }

    if (!response.ok) {
      if (response.status === 429) {
        const wait = (payload && payload.retry_after) || response.headers.get("Retry-After") || 30;
        throw new Error(`요청이 너무 많습니다. ${wait}초 뒤에 다시 시도하세요.`);
      }
      const detail = (payload && payload.detail) || `요청 실패 (HTTP ${response.status})`;
      throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
    }
    return payload;
  }

  // ---------------------------------------------------------------- 화면 전환
  function showLogin(message) {
    $("#app-view").classList.add("hidden");
    $("#login-view").classList.remove("hidden");
    $("#login-error").textContent = message || "";

    const problems = missingConfig();
    const notice = $("#setup-notice");
    if (problems.length) {
      notice.classList.remove("hidden");
      notice.innerHTML = `설정이 필요합니다: <b>${problems.join(", ")}</b><br />config.js 를 채운 뒤 새로고침하세요.`;
    } else {
      notice.classList.add("hidden");
    }
    mountGoogleButton();
  }

  function showApp() {
    $("#login-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");
    $("#user-email").textContent = state.session.email || "";
    renderMembers();
    renderTargetChips();
    renderTurnsSegmented();
    setTab("room");
    refreshFeed({ initial: true });
    if (!state.timer) {
      state.timer = setInterval(() => {
        if (!document.hidden) refreshFeed();
      }, POLL_MS);
    }
  }

  function setTab(name) {
    $$(".tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.tab === name));
    $("#tab-room").classList.toggle("hidden", name !== "room");
    $("#tab-order").classList.toggle("hidden", name !== "order");
    $("#app-view").style.paddingBottom = name === "room" ? "" : "16px";
    $("#quick-form").classList.toggle("hidden", name !== "room");
    if (name === "room") refreshFeed();
  }

  // ---------------------------------------------------------------- Google 로그인
  let googleMounted = false;

  function mountGoogleButton() {
    if (missingConfig().length) return;
    const slot = $("#google-button");
    if (!slot || googleMounted) return;
    if (!window.google || !window.google.accounts || !window.google.accounts.id) {
      // GSI 스크립트가 아직 안 왔으면 잠깐 기다린다.
      setTimeout(mountGoogleButton, 300);
      return;
    }
    window.google.accounts.id.initialize({
      client_id: CFG.GOOGLE_CLIENT_ID,
      callback: onGoogleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: "popup",
    });
    window.google.accounts.id.renderButton(slot, {
      type: "standard",
      theme: "filled_black",
      size: "large",
      shape: "pill",
      text: "continue_with",
      locale: "ko",
    });
    googleMounted = true;
  }

  async function onGoogleCredential(response) {
    if (!response || !response.credential) return;
    $("#login-error").textContent = "";
    try {
      const res = await fetch(relayUrl() + "/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: response.credential }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error((payload && payload.detail) || `로그인 실패 (HTTP ${res.status})`);
      }
      const expSeconds = Math.floor(new Date(payload.expires_at).getTime() / 1000);
      saveSession({
        token: payload.session_token,
        email: payload.email,
        exp: expSeconds || Math.floor(Date.now() / 1000) + 24 * 3600,
      });
      window.google.accounts.id.disableAutoSelect();
      showApp();
    } catch (error) {
      $("#login-error").textContent = error.message;
    }
  }

  // ---------------------------------------------------------------- 피드
  async function refreshFeed(options = {}) {
    if (state.pollBusy || !state.session) return;
    state.pollBusy = true;
    try {
      const feed = await api("/api/agent-chat/feed?limit=100");
      state.failures = 0;
      const previous = state.lastSeq;
      state.feed = feed;
      state.lastSeq = feed.cursor || 0;
      renderMessages(previous && feed.cursor > previous);
      renderPending();
      renderBadge();
      ackVisible();
    } catch (error) {
      if (error.message === "세션 만료") return;
      state.failures += 1;
      const badge = $("#meeting-badge");
      badge.textContent = state.failures > 1 ? "서버 깨우는 중…" : "연결 확인 중…";
      badge.classList.remove("live");
      if (options.initial || state.failures === 1) toast(error.message);
    } finally {
      state.pollBusy = false;
    }
  }

  function renderBadge() {
    const badge = $("#meeting-badge");
    const meeting = (state.feed.meetings || [])[state.feed.meetings.length - 1];
    const pending = state.feed.pending || [];
    badge.classList.remove("live");
    if (pending.length) {
      const head = pending[0];
      badge.textContent = `${AGENTS[head.target] ? AGENTS[head.target].label : head.target} 차례`;
      badge.classList.add("live");
      return;
    }
    if (meeting && meeting.status === "open") {
      badge.textContent = `회의 ${meeting.turn_index}/${meeting.max_turns}`;
      return;
    }
    if (meeting && meeting.status === "closed") {
      badge.textContent = `회의 종료 ${meeting.done_turns}턴`;
      return;
    }
    badge.textContent = "대기";
  }

  function renderMembers() {
    const box = $("#members");
    box.innerHTML = Object.keys(AGENTS)
      .map((key) => {
        const shortName = key === "claude_duet" ? "클로드" : AGENTS[key].label;
        const emergency = AGENTS[key].emergency ? " emergency" : "";
        return `<div class="member"${AGENTS[key].emergency ? ' title="비상 호출 전용 — @인스팅트 로 부를 때만 답합니다"' : ""}><div class="avatar ${key}${emergency}">${AGENTS[key].emoji}</div><span class="name">${shortName}</span></div>`;
      })
      .join("");
  }

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatText(text) {
    return escapeHtml(text).replace(MENTION_RE, (match) => `<span class="mention">${match}</span>`);
  }

  function formatTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }

  function messageNode(message) {
    const agent = AGENTS[message.speaker] || { label: message.speaker_label || message.speaker, emoji: "🤖" };
    const mine = message.speaker === "pickle";
    const finalTag = message.final ? " final" : "";
    const turnLabel =
      message.role === "instruction"
        ? message.kind || "지시"
        : `${message.turn_index}/${message.max_turns} · ${message.kind || ""}`;
    const node = document.createElement("div");
    node.className = "msg" + (mine ? " mine" : "");
    node.innerHTML = `
      <div class="avatar ${message.speaker}">${agent.emoji}</div>
      <div class="body">
        <div class="meta">
          <span class="who-name">${escapeHtml(agent.label)}</span>
          <span class="tag${finalTag}">${escapeHtml(turnLabel)}</span>
          <span class="time">${formatTime(message.created_at)}</span>
        </div>
        <div class="bubble">${formatText(message.text)}</div>
      </div>`;
    return node;
  }

  function renderMessages(scrollToBottom = false) {
    const box = $("#messages");
    const messages = state.feed.messages || [];
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;

    if (!messages.length) {
      box.innerHTML = `<p class="empty">아직 대화가 없습니다. <b>비서실 지시서</b>에서 첫 지시를 내려 보세요.</p>`;
      return;
    }

    box.innerHTML = "";
    const cutoff = Math.max(1, messages.length - 3);
    let lastMeeting = null;
    let fold = null;

    const flushFold = () => {
      if (!fold || !fold.children.length) {
        fold = null;
        return;
      }
      const details = document.createElement("details");
      details.className = "fold";
      const summary = document.createElement("summary");
      summary.textContent = `앞선 논의 접기 (${fold.children.length}건)`;
      const body = document.createElement("div");
      body.className = "fold-body";
      while (fold.firstChild) body.appendChild(fold.firstChild);
      details.appendChild(summary);
      details.appendChild(body);
      box.appendChild(details);
      fold = null;
    };

    messages.forEach((message, index) => {
      if (message.meeting_id !== lastMeeting) {
        flushFold();
        const divider = document.createElement("div");
        divider.className = "meeting-divider";
        divider.textContent = message.topic || "회의";
        box.appendChild(divider);
        lastMeeting = message.meeting_id;
      }
      const keep = index === 0 || index >= cutoff || message.role === "instruction";
      const node = messageNode(message);
      if (keep) {
        flushFold();
        box.appendChild(node);
      } else {
        if (!fold) fold = document.createElement("div");
        fold.appendChild(node);
      }
    });
    flushFold();

    if (scrollToBottom || nearBottom) box.scrollTop = box.scrollHeight;
  }

  function renderPending() {
    const box = $("#pending-card");
    const pending = state.feed.pending || [];
    if (!pending.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    const item = pending[0];
    const agent = AGENTS[item.target] || { label: item.speaker_label || item.target, emoji: "🤖" };
    const canReply = item.target === "pickle";
    box.classList.remove("hidden");
    box.innerHTML = `
      <div class="head">
        <span class="avatar ${item.target}">${agent.emoji}</span>
        <span>${escapeHtml(agent.label)} 차례</span>
        <span class="dots">${escapeHtml(`${item.turn_index}/${item.max_turns} · ${item.kind || ""}`)}</span>
      </div>
      ${
        canReply
          ? `<textarea id="pending-input" rows="3" placeholder="피클로 답하기"></textarea>
             <div class="row"><button type="button" class="primary" id="pending-send">이 턴에 답하기</button></div>`
          : `<p class="tiny muted">답변이 도착하면 25초 안에 이 방에 올라옵니다.</p>`
      }
      ${
        item.message
          ? `<details class="fold"><summary>이번 턴 지시문 보기</summary><div class="bubble">${formatText(
              item.message
            )}</div></details>`
          : ""
      }`;

    if (canReply) {
      $("#pending-send").addEventListener("click", () => submitReply(item.id, $("#pending-input")));
    }
  }

  async function submitReply(turnId, textarea) {
    const text = (textarea.value || "").trim();
    if (!text) return toast("답변을 적어 주세요.");
    const button = $("#pending-send");
    if (button) button.disabled = true;
    try {
      const result = await api("/api/muse-chat/reply", { method: "POST", body: { id: turnId, reply: text } });
      textarea.value = "";
      if (result.duplicate) toast("이미 답변이 기록된 턴입니다.");
      else toast(result.next_turn ? "다음 턴이 열렸습니다." : "회의를 마무리했습니다.");
      await refreshFeed();
    } catch (error) {
      toast(error.message);
      if (button) button.disabled = false;
    }
  }

  async function ackVisible() {
    const ids = [];
    (state.feed.messages || []).forEach((message) => {
      if (!message.acked && !state.acked.has(message.turn_id)) ids.push(message.turn_id);
    });
    if (!ids.length) return;
    const unique = Array.from(new Set(ids)).slice(0, 40);
    unique.forEach((id) => state.acked.add(id));
    try {
      await api("/api/muse-chat/ack", { method: "POST", body: { ids: unique } });
    } catch (error) {
      /* 확인 처리는 실패해도 화면에 영향 없음 */
    }
  }

  // ---------------------------------------------------------------- 지시서
  function renderTargetChips() {
    const box = $("#target-chips");
    box.innerHTML = TARGETS.map((key) => {
      const on = state.prefs.targets.includes(key);
      const note = AGENTS[key].emergency ? `<span class="chip-note">비상</span>` : "";
      return `<button type="button" class="chip" data-target="${key}" aria-pressed="${on}">
        <span class="dot" style="background:var(--${key === "claude_duet" ? "duet" : key})"></span>
        ${AGENTS[key].label}${note}
      </button>`;
    }).join("");
    $$(".chip", box).forEach((chip) => {
      chip.addEventListener("click", () => {
        const key = chip.dataset.target;
        const set = new Set(state.prefs.targets);
        if (set.has(key)) set.delete(key);
        else set.add(key);
        state.prefs.targets = Array.from(set);
        savePrefs();
        renderTargetChips();
      });
    });
  }

  function renderTurnsSegmented() {
    const box = $("#turns-segmented");
    $$("button", box).forEach((button) => {
      button.classList.toggle("active", Number(button.dataset.turns) === state.prefs.turns);
      button.onclick = () => {
        state.prefs.turns = Number(button.dataset.turns);
        savePrefs();
        renderTurnsSegmented();
      };
    });
  }

  async function sendOrder(event) {
    event.preventDefault();
    const text = ($("#order-input").value || "").trim();
    const topic = ($("#order-topic").value || "").trim();
    if (!text) return toast("지시 내용을 적어 주세요.");
    const button = $("#order-send");
    button.disabled = true;
    try {
      const body = { message: text, meeting_turns: state.prefs.turns };
      if (state.prefs.targets.length) body.targets = state.prefs.targets;
      if (topic) body.topic = topic;
      const result = await api("/api/muse-chat/send", { method: "POST", body });
      const target = AGENTS[result.turn.target] ? AGENTS[result.turn.target].label : result.turn.target;
      toast(
        result.routing.memo_only
          ? "메모로 남겼습니다."
          : `${target}에게 ${result.meeting.max_turns}턴 회의를 열었습니다.`
      );
      $("#order-input").value = "";
      setTab("room");
      await refreshFeed({ initial: true });
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  async function sendQuick(event) {
    event.preventDefault();
    const input = $("#quick-input");
    const text = (input.value || "").trim();
    if (!text) return;
    const button = $("#quick-send");
    button.disabled = true;
    try {
      await api("/api/muse-chat/send", { method: "POST", body: { message: text, meeting_turns: 1 } });
      input.value = "";
      input.style.height = "auto";
      await refreshFeed();
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  // ---------------------------------------------------------------- 토스트
  let toastTimer = null;
  function toast(message) {
    const box = $("#toast");
    if (!box) return;
    box.textContent = message;
    box.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.add("hidden"), 3600);
  }

  // ---------------------------------------------------------------- 이벤트
  function bindEvents() {
    $("#logout").addEventListener("click", () => {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
      googleMounted = false;
      clearSession("");
    });

    $$(".tab").forEach((tab) => tab.addEventListener("click", () => setTab(tab.dataset.tab)));
    $("#order-form").addEventListener("submit", sendOrder);
    $("#quick-form").addEventListener("submit", sendQuick);
    $("#refresh").addEventListener("click", () => refreshFeed());

    const input = $("#quick-input");
    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 120) + "px";
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        $("#quick-form").requestSubmit();
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.session) refreshFeed();
    });
  }

  // ---------------------------------------------------------------- 시작
  function boot() {
    loadPrefs();
    bindEvents();
    state.session = loadSession();
    if (state.session) {
      showApp();
    } else {
      showLogin("");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
