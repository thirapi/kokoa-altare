(() => {
  if (globalThis.__cocoaContentLoaded) return;
  globalThis.__cocoaContentLoaded = true;

  const refMap = new Map();
  let overlayState = null;
  let hideTimer = null;
  let busyTimer = null;
  let lastCursorPos = { x: Math.round(window.innerWidth * 0.5), y: Math.round(window.innerHeight * 0.3) };

  const INTERACTIVE_SELECTOR = [
    "a[href]",
    "button",
    "input:not([type='hidden'])",
    "textarea",
    "select",
    "[role='button']",
    "[role='link']",
    "[role='menuitem']",
    "[role='tab']",
    "[role='checkbox']",
    "[role='switch']",
    "[contenteditable='true']",
  ].join(",");

  function ensureOverlay() {
    if (overlayState && document.contains(overlayState.host)) return overlayState;

    const host = document.createElement("div");
    host.id = "cocoa-browser-overlay-root";
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";

    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .root {
          --ink: #1f1a17;
          --ink-soft: #3a322d;
          --muted: #6b625c;
          --paper: #ffffff;
          --line: rgba(31, 26, 23, 0.12);
          --cocoa: #8a4b2a;
          --cocoa-wash: rgba(138, 75, 42, 0.08);
          --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          font: 400 13px/1.45 var(--font);
          color: var(--ink);
          -webkit-font-smoothing: antialiased;
        }
        .frame {
          position: fixed; inset: 0; pointer-events: none;
          box-shadow: inset 0 0 0 2px var(--cocoa), inset 0 0 14px rgba(138, 75, 42, 0.12);
        }
        @keyframes cocoaBreathe {
          0%, 100% { opacity: 0.45; }
          50% { opacity: 1; }
        }
        .frame-glow {
          position: fixed; inset: 0; pointer-events: none;
          box-shadow:
            inset 0 0 20px 2px rgba(138, 75, 42, 0.24),
            inset 0 0 44px rgba(138, 75, 42, 0.10);
          opacity: 0;
          transition: opacity 260ms ease;
          will-change: opacity;
        }
        .root[data-busy="true"] .frame-glow {
          opacity: 0.75;
          animation: cocoaBreathe 3.4s ease-in-out infinite;
        }
        .pill {
          position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
          display: inline-flex; align-items: center; gap: 12px;
          height: 36px; padding: 0 4px 0 14px; border-radius: 999px;
          background: var(--ink); color: #f5f1ee;
          box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.08), 0 8px 24px rgba(31, 26, 23, 0.22);
          font: 500 13px/1 var(--font);
          max-width: calc(100vw - 32px);
          pointer-events: auto;
        }
        .status-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .stop-btn {
          height: 28px; padding: 0 12px; border: 0; border-radius: 999px;
          background: rgba(255, 255, 255, 0.12); color: #fff; cursor: pointer;
          font: 500 12.5px/1 var(--font);
          transition: background 120ms ease;
        }
        .stop-btn:hover { background: #c2412d; }
        .cursor {
          position: fixed; top: 0; left: 0; pointer-events: none;
          display: flex; align-items: flex-start;
          transform: translate3d(${lastCursorPos.x}px, ${lastCursorPos.y}px, 0);
          transition: transform 520ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease;
          will-change: transform;
        }
        .cursor-press {
          display: flex; align-items: flex-start;
          transform-origin: 2px 2px;
          transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        .cursor[data-pressed="true"] .cursor-press { transform: scale(0.88); transition-duration: 80ms; }
        .cursor svg { display: block; margin: -2px 0 0 -2px; filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.3)); }
        .cursor-tag {
          margin: 20px 0 0 -6px;
          padding: 3px 8px; border-radius: 6px;
          background: var(--cocoa); color: #fff;
          font: 500 12px/1.2 var(--font);
          white-space: nowrap;
          box-shadow: 0 2px 6px rgba(31, 26, 23, 0.18);
        }
        .highlight-box {
          position: fixed; pointer-events: none; border-radius: 6px;
          box-shadow: 0 0 0 1.5px var(--cocoa);
          background: var(--cocoa-wash);
          transition: left 180ms ease, top 180ms ease, width 180ms ease, height 180ms ease, opacity 180ms ease;
          opacity: 0;
        }
        @keyframes cocoaRipple {
          0% { transform: translate(-50%, -50%) scale(0.4); opacity: 0.9; }
          100% { transform: translate(-50%, -50%) scale(1.6); opacity: 0; }
        }
        .ripple {
          position: fixed; width: 36px; height: 36px; border-radius: 50%;
          border: 1.5px solid var(--cocoa); pointer-events: none; opacity: 0;
        }
        .ripple.active { animation: cocoaRipple 450ms cubic-bezier(0.25, 0.8, 0.25, 1) forwards; }
        .approval-card {
          position: fixed; z-index: 2147483647; width: 300px;
          padding: 14px; border-radius: 12px;
          background: var(--paper); color: var(--ink);
          box-shadow: 0 0 0 1px var(--line), 0 12px 32px rgba(31, 26, 23, 0.18);
          pointer-events: auto;
          display: none;
        }
        .approval-card.open { display: block; }
        .approval-title { font: 600 13.5px/1.3 var(--font); margin: 0 0 4px; }
        .approval-summary {
          color: var(--muted); margin: 0 0 12px; word-break: break-word;
          font-size: 12.5px; line-height: 1.45;
          max-height: 74px; overflow: hidden;
        }
        .approval-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
        .ap-btn {
          height: 32px; padding: 0 12px; border: 0; border-radius: 8px; cursor: pointer;
          font: 500 12.5px/1 var(--font);
          transition: background 120ms ease, box-shadow 120ms ease;
        }
        .ap-allow { background: var(--ink); color: #fff; }
        .ap-allow:hover { background: var(--ink-soft); }
        .ap-deny { background: var(--paper); color: var(--ink); box-shadow: inset 0 0 0 1px var(--line); }
        .ap-deny:hover { box-shadow: inset 0 0 0 1px rgba(31, 26, 23, 0.28); }
        .ap-session {
          grid-column: 1 / -1; height: 28px; background: transparent; color: var(--cocoa);
        }
        .ap-session:hover { background: var(--cocoa-wash); }
        @media (prefers-reduced-motion: reduce) {
          .cursor, .cursor-press, .highlight-box, .frame-glow { transition: none; }
          .ripple.active { animation: none; }
          .root[data-busy="true"] .frame-glow { animation: none; opacity: 0.7; }
        }
      </style>
      <div class="root">
        <div class="frame"></div>
        <div class="frame-glow" aria-hidden="true"></div>
        <div class="highlight-box"></div>
        <div class="ripple"></div>
        <div class="cursor" aria-hidden="true">
          <div class="cursor-press">
            <svg width="26" height="26" viewBox="0 0 22 22" fill="none">
              <path d="M3 2.5 18 9.4 11.2 11.6 8.9 18.5Z" fill="#1f1a17" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>
            </svg>
            <div class="cursor-tag">Cocoa</div>
          </div>
        </div>
        <div class="pill" role="status">
          <span class="status-text">Cocoa siap</span>
          <button class="stop-btn" type="button">Stop</button>
        </div>
        <div class="approval-card" role="dialog" aria-label="Cocoa minta izin">
          <p class="approval-title">Cocoa minta izin</p>
          <p class="approval-summary"></p>
          <div class="approval-actions">
            <button class="ap-btn ap-allow" data-decision="approve" type="button">Izinkan</button>
            <button class="ap-btn ap-deny" data-decision="deny" type="button">Tolak</button>
            <button class="ap-btn ap-session" data-decision="approve_session" type="button">Izinkan semua aksi selama 15 menit</button>
          </div>
        </div>
      </div>
    `;

    const stopBtn = shadow.querySelector(".stop-btn");
    stopBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeOverlay();
      chrome.runtime.sendMessage({ type: "STOP_FROM_PAGE" }).catch(() => {});
    });

    const approvalCard = shadow.querySelector(".approval-card");
    const approvalSummary = shadow.querySelector(".approval-summary");
    for (const btn of shadow.querySelectorAll(".ap-btn")) {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const approvalId = approvalCard.dataset.approvalId;
        const decision = btn.dataset.decision;
        if (!approvalId || !decision) return;
        approvalCard.classList.remove("open");
        approvalCard.dataset.approvalId = "";
        if (decision === "deny") {
          removeOverlay();
        } else {
          showStatus(decision === "approve_session" ? "Auto-sesi aktif, melanjutkan..." : "Diizinkan, melanjutkan...", 8000);
          setBusy(true);
        }
        chrome.runtime.sendMessage({ type: "BROWSER_APPROVAL_DECISION", approvalId, decision }).catch(() => {});
      });
    }

    (document.documentElement || document.body).appendChild(host);
    overlayState = {
      host,
      shadow,
      root: shadow.querySelector(".root"),
      statusText: shadow.querySelector(".status-text"),
      cursor: shadow.querySelector(".cursor"),
      highlight: shadow.querySelector(".highlight-box"),
      ripple: shadow.querySelector(".ripple"),
      approvalCard,
      approvalSummary,
    };
    return overlayState;
  }

  function removeOverlay() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (busyTimer) {
      clearTimeout(busyTimer);
      busyTimer = null;
    }
    if (overlayState?.host) {
      overlayState.host.remove();
    }
    overlayState = null;
  }

  function setBusy(busy) {
    if (busyTimer) {
      clearTimeout(busyTimer);
      busyTimer = null;
    }
    if (!overlayState?.root) return;
    overlayState.root.dataset.busy = busy ? "true" : "false";
  }

  function showStatus(text, autoHideMs = 10000) {
    const ov = ensureOverlay();
    ov.statusText.textContent = String(text || "Cocoa aktif");
    if (hideTimer) clearTimeout(hideTimer);
    if (autoHideMs > 0) {
      hideTimer = setTimeout(removeOverlay, autoHideMs);
    }
  }

  function highlightElement(el) {
    const ov = ensureOverlay();
    const r = el.getBoundingClientRect();
    ov.highlight.style.left = `${Math.max(0, r.left - 3)}px`;
    ov.highlight.style.top = `${Math.max(0, r.top - 3)}px`;
    ov.highlight.style.width = `${r.width + 6}px`;
    ov.highlight.style.height = `${r.height + 6}px`;
    ov.highlight.style.opacity = "1";
    return r;
  }

  async function glideCursorTo(el, statusMsg) {
    el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    await new Promise((r) => setTimeout(r, 220));
    const ov = ensureOverlay();
    showStatus(statusMsg, 12000);
    const rect = highlightElement(el);
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    lastCursorPos = { x, y };
    ov.cursor.style.opacity = "1";
    ov.cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    await new Promise((r) => setTimeout(r, 440));
    return { x, y, rect };
  }

  async function playRipple(x, y) {
    const ov = ensureOverlay();
    ov.ripple.style.left = `${x}px`;
    ov.ripple.style.top = `${y}px`;
    ov.ripple.classList.remove("active");
    void ov.ripple.offsetWidth;
    ov.ripple.classList.add("active");
    ov.cursor.dataset.pressed = "true";
    await new Promise((r) => setTimeout(r, 120));
    ov.cursor.dataset.pressed = "false";
    await new Promise((r) => setTimeout(r, 100));
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 4 && rect.height >= 4;
  }

  function describeElement(el) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    const type = tag === "input" ? (el.getAttribute("type") || "text") : null;
    const aria = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "";
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
    const name = el.getAttribute("name") || "";
    let value;
    if (tag === "input" || tag === "textarea" || tag === "select") {
      value = type === "password" ? (el.value ? "***" : "") : String(el.value || "").slice(0, 80);
    }
    return {
      tag: role ? `${tag}[role=${role}]` : (type ? `${tag}[type=${type}]` : tag),
      label: aria || text || name || "(tanpa label)",
      ...(value !== undefined && value !== "" ? { value } : {}),
      ...(tag === "a" && el.getAttribute("href") ? { href: el.getAttribute("href").slice(0, 140) } : {}),
    };
  }

  function detectCaptcha() {
    const iframeCaptcha = document.querySelector(
      "iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='challenges.cloudflare.com'], .g-recaptcha, .h-captcha, .cf-turnstile"
    );
    return Boolean(iframeCaptcha);
  }

  function takeSnapshot() {
    refMap.clear();
    const elements = [];
    const seen = new Set();
    for (const el of document.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (seen.has(el) || !isElementVisible(el)) continue;
      if (el.closest("#cocoa-browser-overlay-root")) continue;
      seen.add(el);
      const ref = `e${elements.length + 1}`;
      refMap.set(ref, el);
      elements.push({ ref, ...describeElement(el) });
      if (elements.length >= 120) break;
    }

    const bodyText = String(document.body?.innerText || "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 6000);

    return {
      url: location.href,
      title: document.title || "",
      captchaDetected: detectCaptcha(),
      interactiveCount: elements.length,
      elements,
      text: bodyText,
    };
  }

  function getElByRef(ref) {
    const clean = String(ref || "").trim();
    const el = refMap.get(clean);
    if (!el || !el.isConnected) {
      throw new Error(`Elemen "${clean}" tidak ditemukan atau halaman sudah berubah. Panggil browserReadPage dulu.`);
    }
    return el;
  }

  function setNativeInputValue(el, val) {
    const proto = el.tagName === "TEXTAREA"
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor?.set) {
      descriptor.set.call(el, val);
    } else {
      el.value = val;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function handleAction(action, params = {}) {
    if (action === "abort") {
      removeOverlay();
      return { aborted: true };
    }

    if (action === "clear_approval") {
      if (overlayState?.approvalCard) {
        const curId = overlayState.approvalCard.dataset.approvalId;
        if (!params.approvalId || !curId || curId === String(params.approvalId)) {
          overlayState.approvalCard.classList.remove("open");
          overlayState.approvalCard.dataset.approvalId = "";
        }
      }
      return { cleared: true };
    }

    if (action === "show_approval") {
      const ov = ensureOverlay();
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      setBusy(false);
      ov.statusText.textContent = "Menunggu izin kamu...";
      ov.approvalCard.dataset.approvalId = String(params.approvalId || "");
      ov.approvalSummary.textContent = String(params.summary || params.tool || "Aksi browser");

      let cardLeft = Math.max(12, window.innerWidth - 310);
      let cardTop = 58;
      if (params.args?.ref) {
        try {
          const el = getElByRef(params.args.ref);
          const { rect } = await glideCursorTo(el, "Menunggu izin kamu...");
          setBusy(false);
          if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
          }
          cardLeft = Math.min(Math.max(12, Math.round(rect.left)), Math.max(12, window.innerWidth - 310));
          const belowTop = Math.round(rect.bottom + 12);
          cardTop = belowTop + 165 < window.innerHeight
            ? Math.max(56, belowTop)
            : Math.max(56, Math.round(rect.top - 165));
        } catch (_) {}
      }
      ov.approvalCard.style.left = `${cardLeft}px`;
      ov.approvalCard.style.top = `${cardTop}px`;
      ov.approvalCard.style.right = "auto";
      ov.approvalCard.classList.add("open");
      return { shown: true };
    }

    if (action === "read_page") {
      showStatus(params.statusText || "Membaca elemen halaman...", 6000);
      setBusy(true);
      try {
        return takeSnapshot();
      } finally {
        busyTimer = setTimeout(() => setBusy(false), 900);
      }
    }

    if (action === "click") {
      const el = getElByRef(params.ref);
      const label = params.description || (el.innerText || el.getAttribute("aria-label") || params.ref).trim().slice(0, 35);
      showStatus(`Mengklik: ${label}`, 12000);
      setBusy(true);
      try {
        const { x, y } = await glideCursorTo(el, `Mengklik: ${label}`);
        await playRipple(x, y);
        el.focus?.();
        for (const evType of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
          el.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
        }
        el.click();
        await new Promise((r) => setTimeout(r, 400));
        showStatus("Klik selesai", 4000);
        return { clicked: params.ref, ...takeSnapshot() };
      } finally {
        setBusy(false);
      }
    }

    if (action === "type") {
      const el = getElByRef(params.ref);
      const text = String(params.text ?? "");
      showStatus(`Mengetik ke ${params.ref}...`, 12000);
      setBusy(true);
      try {
        await glideCursorTo(el, `Mengetik ke ${params.ref}...`);
        el.focus?.();
        if (el.isContentEditable) {
          try {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            sel?.removeAllRanges();
            sel?.addRange(range);
            if (params.clear !== false) {
              document.execCommand("selectAll", false, null);
              document.execCommand("delete", false, null);
            } else {
              range.collapse(false);
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
            const inserted = document.execCommand("insertText", false, text);
            if (!inserted && !(el.innerText || "").includes(text)) {
              el.textContent = params.clear === false ? `${el.textContent}${text}` : text;
              el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
            }
          } catch (_) {
            el.textContent = params.clear === false ? `${el.textContent}${text}` : text;
            el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
          }
        } else {
          const nextVal = params.clear === false ? `${el.value || ""}${text}` : text;
          setNativeInputValue(el, nextVal);
        }
        if (params.pressEnter) {
          const enterInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
          el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
          el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
          el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
          if (!el.isContentEditable) {
            el.form?.requestSubmit?.();
          }
        }
        await new Promise((r) => setTimeout(r, 450));
        const inputAfter = el.isContentEditable
          ? (el.innerText || "").replace(/\s+/g, " ").trim()
          : (el.type === "password" ? (el.value ? "***" : "") : String(el.value || ""));
        showStatus("Ketik selesai", 4000);
        return { typed: params.ref, length: text.length, inputAfter, ...takeSnapshot() };
      } finally {
        setBusy(false);
      }
    }

    if (action === "scroll") {
      showStatus(`Scroll ${params.direction || "down"}...`, 4000);
      setBusy(true);
      try {
        const dir = String(params.direction || "down").toLowerCase();
        const amt = Number(params.amount) || 500;
        if (dir === "top") window.scrollTo({ top: 0, behavior: "smooth" });
        else if (dir === "bottom") window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
        else if (dir === "up") window.scrollBy({ top: -Math.abs(amt), behavior: "smooth" });
        else window.scrollBy({ top: Math.abs(amt), behavior: "smooth" });
        await new Promise((r) => setTimeout(r, 380));
        return { scrolled: dir, ...takeSnapshot() };
      } finally {
        setBusy(false);
      }
    }

    if (action === "press_key") {
      const key = String(params.key || "Enter");
      showStatus(`Menekan tombol ${key}...`, 4000);
      setBusy(true);
      try {
        const target = document.activeElement || document.body;
        target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
        if (key === "Enter" && target?.form) {
          target.form.requestSubmit?.();
        }
        await new Promise((r) => setTimeout(r, 350));
        return { pressed: key, ...takeSnapshot() };
      } finally {
        setBusy(false);
      }
    }

    throw new Error(`Aksi browser tidak dikenal: ${action}`);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "COCOA_PING") {
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "COCOA_CMD") {
      handleAction(msg.action, msg.params)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ __cocoaError: err?.message || String(err) }));
      return true;
    }
    return false;
  });
})();
