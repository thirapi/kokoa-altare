(() => {
  if (globalThis.__cocoaContentLoaded) return;
  globalThis.__cocoaContentLoaded = true;

  const refMap = new Map();
  let overlayState = null;
  let hideTimer = null;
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
        @keyframes cocoaPulse {
          0%, 100% { box-shadow: inset 0 0 0 3px rgba(245, 130, 32, 0.85), inset 0 0 28px rgba(245, 130, 32, 0.25); }
          50% { box-shadow: inset 0 0 0 4px rgba(251, 146, 60, 1), inset 0 0 40px rgba(245, 130, 32, 0.42); }
        }
        @keyframes cocoaRipple {
          0% { transform: translate(-50%, -50%) scale(0.35); opacity: 0.95; }
          100% { transform: translate(-50%, -50%) scale(2.2); opacity: 0; }
        }
        .frame {
          position: fixed; inset: 0; pointer-events: none;
          animation: cocoaPulse 2.2s ease-in-out infinite;
          transition: opacity 0.25s ease;
        }
        .pill {
          position: fixed; top: 14px; right: 16px;
          display: inline-flex; align-items: center; gap: 10px;
          padding: 7px 12px; border-radius: 999px;
          background: rgba(17, 24, 39, 0.92); color: #fff7ed;
          border: 1px solid rgba(251, 146, 60, 0.65);
          box-shadow: 0 10px 25px rgba(0, 0, 0, 0.35);
          font: 600 12.5px/1.2 system-ui, -apple-system, sans-serif;
          pointer-events: auto; backdrop-filter: blur(8px);
        }
        .dot {
          width: 8px; height: 8px; border-radius: 50%;
          background: #fb923c; box-shadow: 0 0 8px #fb923c;
        }
        .stop-btn {
          border: 0; border-radius: 999px; padding: 4px 10px;
          background: #ef4444; color: #fff; cursor: pointer;
          font: 700 11.5px/1.2 system-ui, sans-serif;
        }
        .stop-btn:hover { background: #dc2626; }
        .cursor {
          position: fixed; top: 0; left: 0; pointer-events: none;
          transform: translate3d(${lastCursorPos.x}px, ${lastCursorPos.y}px, 0);
          transition: transform 420ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease;
          filter: drop-shadow(0 4px 8px rgba(0,0,0,0.45));
        }
        .cursor-tag {
          margin-left: 14px; margin-top: -4px;
          padding: 2px 7px; border-radius: 6px;
          background: #ea580c; color: #fff;
          font: 700 11px/1.2 system-ui, sans-serif;
          white-space: nowrap;
        }
        .highlight-box {
          position: fixed; pointer-events: none; border-radius: 6px;
          border: 2px solid #fb923c; background: rgba(251, 146, 60, 0.14);
          transition: all 180ms ease; opacity: 0;
        }
        .ripple {
          position: fixed; width: 26px; height: 26px; border-radius: 50%;
          border: 3px solid #fb923c; pointer-events: none;
          opacity: 0;
        }
        .ripple.active { animation: cocoaRipple 460ms ease-out forwards; }
        .approval-card {
          position: fixed; z-index: 2147483647; width: 292px;
          padding: 11px 13px; border-radius: 12px;
          background: rgba(15, 23, 42, 0.96); color: #f8fafc;
          border: 1px solid rgba(251, 146, 60, 0.78);
          box-shadow: 0 14px 32px rgba(0, 0, 0, 0.48);
          font: 12.5px/1.4 system-ui, -apple-system, sans-serif;
          pointer-events: auto; backdrop-filter: blur(10px);
          display: none;
        }
        .approval-card.open { display: block; }
        .approval-title { font-weight: 700; color: #fdba74; margin-bottom: 4px; font-size: 12px; }
        .approval-summary {
          color: #e2e8f0; margin-bottom: 9px; word-break: break-word;
          font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11.5px;
          max-height: 76px; overflow: hidden;
        }
        .approval-actions { display: flex; flex-wrap: wrap; gap: 6px; }
        .ap-btn {
          border: 0; border-radius: 8px; padding: 6px 9px; cursor: pointer;
          font: 600 11.5px/1.2 system-ui, sans-serif; color: #fff;
        }
        .ap-allow { background: #16a34a; flex: 1; }
        .ap-allow:hover { background: #15803d; }
        .ap-deny { background: #dc2626; flex: 1; }
        .ap-deny:hover { background: #b91c1c; }
        .ap-session { background: #ea580c; width: 100%; }
        .ap-session:hover { background: #c2410c; }
      </style>
      <div class="frame"></div>
      <div class="highlight-box"></div>
      <div class="ripple"></div>
      <div class="cursor">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
          <path d="M4 3L19 10.5L12.3 13.1L9.7 19.8L4 3Z" fill="#fb923c" stroke="#111827" stroke-width="1.6" stroke-linejoin="round"/>
        </svg>
        <div class="cursor-tag">Cocoa</div>
      </div>
      <div class="pill">
        <span class="dot"></span>
        <span class="status-text">Cocoa siap...</span>
        <button class="stop-btn" type="button">🛑 Stop</button>
      </div>
      <div class="approval-card">
        <div class="approval-title">🐾 Cocoa minta izin</div>
        <div class="approval-summary"></div>
        <div class="approval-actions">
          <button class="ap-btn ap-allow" data-decision="approve" type="button">✅ Izinkan</button>
          <button class="ap-btn ap-deny" data-decision="deny" type="button">❌ Tolak</button>
          <button class="ap-btn ap-session" data-decision="approve_session" type="button">⚡ Sesi ini (15 mnt)</button>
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
        }
        chrome.runtime.sendMessage({ type: "BROWSER_APPROVAL_DECISION", approvalId, decision }).catch(() => {});
      });
    }

    (document.documentElement || document.body).appendChild(host);
    overlayState = {
      host,
      shadow,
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
    if (overlayState?.host) {
      overlayState.host.remove();
    }
    overlayState = null;
  }

  function showStatus(text, autoHideMs = 10000) {
    const ov = ensureOverlay();
    ov.statusText.textContent = String(text || "Cocoa aktif...");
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
    await new Promise((r) => setTimeout(r, 220));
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
      ov.statusText.textContent = "Menunggu izin kamu...";
      ov.approvalCard.dataset.approvalId = String(params.approvalId || "");
      ov.approvalSummary.textContent = String(params.summary || params.tool || "Aksi browser");

      let cardLeft = Math.max(12, window.innerWidth - 310);
      let cardTop = 58;
      if (params.args?.ref) {
        try {
          const el = getElByRef(params.args.ref);
          const { rect } = await glideCursorTo(el, "Menunggu izin kamu...");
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
      return takeSnapshot();
    }

    if (action === "click") {
      const el = getElByRef(params.ref);
      const label = params.description || (el.innerText || el.getAttribute("aria-label") || params.ref).trim().slice(0, 35);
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
    }

    if (action === "type") {
      const el = getElByRef(params.ref);
      const text = String(params.text ?? "");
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
    }

    if (action === "scroll") {
      showStatus(`Scroll ${params.direction || "down"}...`, 4000);
      const dir = String(params.direction || "down").toLowerCase();
      const amt = Number(params.amount) || 500;
      if (dir === "top") window.scrollTo({ top: 0, behavior: "smooth" });
      else if (dir === "bottom") window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
      else if (dir === "up") window.scrollBy({ top: -Math.abs(amt), behavior: "smooth" });
      else window.scrollBy({ top: Math.abs(amt), behavior: "smooth" });
      await new Promise((r) => setTimeout(r, 380));
      return { scrolled: dir, ...takeSnapshot() };
    }

    if (action === "press_key") {
      const key = String(params.key || "Enter");
      showStatus(`Menekan tombol ${key}...`, 4000);
      const target = document.activeElement || document.body;
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      target.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
      if (key === "Enter" && target?.form) {
        target.form.requestSubmit?.();
      }
      await new Promise((r) => setTimeout(r, 350));
      return { pressed: key, ...takeSnapshot() };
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
