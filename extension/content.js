(() => {
  if (globalThis.__cocoaContentLoaded) return;
  globalThis.__cocoaContentLoaded = true;

  const IS_TOP_FRAME = window === window.top;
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
    "[role='listitem']",
    "[role='option']",
    "[role='row']",
    "[data-testid='conversation']",
    "[tabindex='0']",
    "[contenteditable='true']",
  ].join(",");

  function ensureOverlay() {
    if (!IS_TOP_FRAME) return null;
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
          /* Glow pakai karamel yang lebih terang dari --cocoa supaya terbaca di halaman terang maupun gelap. */
          --glow: 214, 128, 66;
          /* Kursor pastel peach: isi terang + garis tepi gelap supaya tetap terbaca di halaman putih. */
          --cursor-fill: #ffcfae;
          --cursor-edge: #4a3326;
          --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          font: 400 13px/1.45 var(--font);
          color: var(--ink);
          -webkit-font-smoothing: antialiased;
        }
        .frame {
          position: fixed; inset: 0; pointer-events: none;
          box-shadow:
            inset 0 0 0 2px rgb(var(--glow)),
            inset 0 0 0 3px rgba(31, 26, 23, 0.18);
        }
        @keyframes cocoaBreathe {
          0%, 100% { opacity: 0.6; }
          50% { opacity: 1; }
        }
        .frame-glow {
          position: fixed; inset: 0; pointer-events: none;
          box-shadow:
            inset 0 0 14px 4px rgba(var(--glow), 0.75),
            inset 0 0 48px 12px rgba(var(--glow), 0.40),
            inset 0 0 120px 24px rgba(var(--glow), 0.18);
          opacity: 0.7;
          transition: opacity 260ms ease;
          will-change: opacity;
        }
        .root[data-busy="true"] .frame-glow {
          opacity: 1;
          animation: cocoaBreathe 2.6s ease-in-out infinite;
        }
        .pill {
          position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
          display: inline-flex; align-items: center; gap: 12px;
          height: 36px; padding: 0 4px 0 14px; border-radius: 999px;
          background: var(--ink); color: #f5f1ee;
          box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.14), 0 8px 24px rgba(31, 26, 23, 0.28);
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
          background: var(--cursor-fill); color: var(--cursor-edge);
          font: 600 12px/1.2 var(--font);
          white-space: nowrap;
          box-shadow: 0 0 0 1px rgba(74, 51, 38, 0.28), 0 2px 6px rgba(31, 26, 23, 0.18);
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
          .root[data-busy="true"] .frame-glow { animation: none; opacity: 0.9; }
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
              <path d="M3 2.5 18 9.4 11.2 11.6 8.9 18.5Z" fill="var(--cursor-fill)" stroke="var(--cursor-edge)" stroke-width="1.5" stroke-linejoin="round"/>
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
    highlightTarget = null;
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
    if (!IS_TOP_FRAME) return;
    const ov = ensureOverlay();
    if (!ov) return;
    ov.statusText.textContent = String(text || "Cocoa aktif");
    if (hideTimer) clearTimeout(hideTimer);
    if (autoHideMs > 0) {
      hideTimer = setTimeout(removeOverlay, autoHideMs);
    }
  }

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let highlightTarget = null;

  // Ambil kotak yang benar-benar terlihat: link yang terpotong ke 2 baris punya beberapa client rect,
  // dan titik tengah bounding box-nya bisa jatuh di ruang kosong.
  function visibleRect(el) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let best = null;
    let bestArea = 0;
    for (const r of el.getClientRects()) {
      const left = Math.max(0, r.left);
      const top = Math.max(0, r.top);
      const right = Math.min(vw, r.right);
      const bottom = Math.min(vh, r.bottom);
      const area = Math.max(0, right - left) * Math.max(0, bottom - top);
      if (area > bestArea) {
        bestArea = area;
        best = { left, top, right, bottom, width: right - left, height: bottom - top };
      }
    }
    return best;
  }

  function positionHighlight(rect) {
    if (!IS_TOP_FRAME) return;
    const ov = ensureOverlay();
    if (!ov) return;
    if (!rect) {
      ov.highlight.style.opacity = "0";
      return;
    }
    ov.highlight.style.left = `${Math.round(rect.left - 3)}px`;
    ov.highlight.style.top = `${Math.round(rect.top - 3)}px`;
    ov.highlight.style.width = `${Math.round(rect.width + 6)}px`;
    ov.highlight.style.height = `${Math.round(rect.height + 6)}px`;
    ov.highlight.style.opacity = "1";
  }

  // Kotak sorot ikut bergerak kalau halaman di-scroll/di-resize setelah elemen disorot.
  function syncHighlight() {
    if (!overlayState || !highlightTarget) return;
    if (!highlightTarget.isConnected) {
      highlightTarget = null;
      positionHighlight(null);
      return;
    }
    positionHighlight(visibleRect(highlightTarget));
  }
  window.addEventListener("scroll", () => requestAnimationFrame(syncHighlight), { capture: true, passive: true });
  window.addEventListener("resize", () => requestAnimationFrame(syncHighlight), { passive: true });

  function highlightElement(el) {
    highlightTarget = el;
    const rect = visibleRect(el) || el.getBoundingClientRect();
    positionHighlight(rect);
    return rect;
  }

  // Tunggu sampai posisi elemen tidak berubah di 2 frame berturut-turut (scroll halus / animasi selesai).
  async function waitStable(el, timeoutMs = 1500) {
    const t0 = performance.now();
    let prev = null;
    let same = 0;
    while (performance.now() - t0 < timeoutMs) {
      await nextFrame();
      const r = el.getBoundingClientRect();
      const key = `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
      same = key === prev ? same + 1 : 0;
      prev = key;
      if (same >= 2) return true;
    }
    return false;
  }

  function deepElementFromPoint(x, y) {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot && hit !== overlayState?.host) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function hitsTarget(el, hit) {
    if (!hit) return false;
    if (hit === el || el.contains(hit)) return true;
    // <label for=..> atau label yang membungkus input: klik di label = klik di input.
    const label = hit.closest?.("label");
    if (label && (label.control === el || label.contains(el))) return true;
    return false;
  }

  // Cari titik di dalam elemen yang benar-benar menerima klik (tidak tertutup header sticky, modal, dll).
  function findClickPoint(el) {
    const rect = visibleRect(el);
    if (!rect || rect.width < 1 || rect.height < 1) return null;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const candidates = [[cx, cy]];
    for (const fy of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      for (const fx of [0.5, 0.3, 0.7, 0.15, 0.85]) {
        candidates.push([rect.left + rect.width * fx, rect.top + rect.height * fy]);
      }
    }
    for (const [px, py] of candidates) {
      const x = Math.round(px);
      const y = Math.round(py);
      const hit = deepElementFromPoint(x, y);
      if (hitsTarget(el, hit)) return { x, y, rect, hit };
    }
    return { x: Math.round(cx), y: Math.round(cy), rect, hit: deepElementFromPoint(Math.round(cx), Math.round(cy)), covered: true };
  }

  function shortDescribe(node) {
    if (!node || node.nodeType !== 1) return "elemen lain";
    const tag = node.tagName.toLowerCase();
    const id = node.id ? `#${node.id}` : "";
    const cls = typeof node.className === "string" && node.className.trim()
      ? `.${node.className.trim().split(/\s+/).slice(0, 2).join(".")}`
      : "";
    const text = (node.innerText || "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `${tag}${id}${cls}${text ? ` "${text}"` : ""}`;
  }

  // Playwright-style actionability: scroll -> stabil -> hit-test (retry sebentar kalau tertutup) -> gerakkan kursor.
  async function glideCursorTo(el, statusMsg) {
    if (IS_TOP_FRAME) showStatus(statusMsg, 12000);
    const r0 = el.getBoundingClientRect();
    const inView = r0.top >= 0 && r0.left >= 0 && r0.bottom <= window.innerHeight && r0.right <= window.innerWidth;
    if (!inView) el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
    await waitStable(el);

    let point = findClickPoint(el);
    const t0 = performance.now();
    while (point?.covered && performance.now() - t0 < 1200) {
      await sleep(150);
      await waitStable(el, 600);
      point = findClickPoint(el);
    }
    if (!point) throw new Error("Elemen tidak terlihat di layar (ukuran 0 atau di luar viewport).");

    if (!IS_TOP_FRAME) {
      return {
        x: point.x, y: point.y, rect: point.rect, hit: point.hit,
        ...(point.covered ? { coveredBy: shortDescribe(point.hit) } : {}),
      };
    }

    const ov = ensureOverlay();
    highlightElement(el);
    const { x, y } = point;
    lastCursorPos = { x, y };
    ov.cursor.style.opacity = "1";
    ov.cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    await sleep(prefersReducedMotion() ? 60 : 540);
    // Posisi bisa bergeser selama kursor bergerak (lazy load, iklan muncul): ukur ulang sekali.
    const again = findClickPoint(el);
    if (again && !again.covered && (Math.abs(again.x - x) > 4 || Math.abs(again.y - y) > 4)) {
      highlightElement(el);
      lastCursorPos = { x: again.x, y: again.y };
      ov.cursor.style.transform = `translate3d(${again.x}px, ${again.y}px, 0)`;
      await sleep(prefersReducedMotion() ? 30 : 240);
      return { x: again.x, y: again.y, rect: again.rect, hit: again.hit };
    }
    return {
      x, y, rect: point.rect, hit: point.hit,
      ...(point.covered ? { coveredBy: shortDescribe(point.hit) } : {}),
    };
  }

  async function glideToPoint(x, y, statusMsg, { ripple = false, rect = null } = {}) {
    if (!IS_TOP_FRAME) return { x, y };
    const ov = ensureOverlay();
    if (!ov) return { x, y };
    if (statusMsg) showStatus(statusMsg, 12000);
    if (rect) {
      positionHighlight(rect);
    } else {
      positionHighlight(null);
    }
    const nx = Math.round(x);
    const ny = Math.round(y);
    lastCursorPos = { x: nx, y: ny };
    ov.cursor.style.opacity = "1";
    ov.cursor.style.transform = `translate3d(${nx}px, ${ny}px, 0)`;
    await sleep(prefersReducedMotion() ? 60 : 520);
    if (ripple) await playRipple(nx, ny);
    return { x: nx, y: ny };
  }

  function prefersReducedMotion() {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  }

  // Urutan event seperti mouse asli: move -> down -> focus -> up -> click, di elemen paling atas pada titik itu.
  function dispatchHumanClick(el, x, y, hit) {
    const target = hitsTarget(el, hit) ? hit : el;
    const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
    const ptr = { ...base, pointerId: 1, pointerType: "mouse", isPrimary: true };
    target.dispatchEvent(new PointerEvent("pointerover", ptr));
    target.dispatchEvent(new MouseEvent("mouseover", base));
    target.dispatchEvent(new PointerEvent("pointermove", ptr));
    target.dispatchEvent(new MouseEvent("mousemove", base));
    target.dispatchEvent(new PointerEvent("pointerdown", { ...ptr, buttons: 1 }));
    const downOk = target.dispatchEvent(new MouseEvent("mousedown", { ...base, buttons: 1, detail: 1 }));
    if (downOk) (el.matches?.("input,textarea,select,[contenteditable='true'],button,a[href]") ? el : target).focus?.({ preventScroll: true });
    target.dispatchEvent(new PointerEvent("pointerup", ptr));
    target.dispatchEvent(new MouseEvent("mouseup", { ...base, detail: 1 }));
    target.dispatchEvent(new MouseEvent("click", { ...base, detail: 1 }));
  }

  async function playRipple(x, y) {
    if (!IS_TOP_FRAME) return;
    const ov = ensureOverlay();
    if (!ov) return;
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

  function collectInteractiveDeep(root, elements, seen) {
    if (!root || elements.length >= 150) return;
    const matched = root.querySelectorAll?.(INTERACTIVE_SELECTOR) || [];
    for (const el of matched) {
      if (elements.length >= 150) break;
      if (seen.has(el) || !isElementVisible(el)) continue;
      if (el.closest?.("#cocoa-browser-overlay-root")) continue;
      seen.add(el);
      const ref = `e${elements.length + 1}`;
      refMap.set(ref, el);
      elements.push({ ref, ...describeElement(el) });
    }
    // Telusuri open Shadow DOM secara rekursif (komponen web modern / X / Reddit / Discord).
    const all = root.querySelectorAll?.("*") || [];
    for (const node of all) {
      if (elements.length >= 150) break;
      if (node.id === "cocoa-browser-overlay-root") continue;
      if (node.shadowRoot) {
        collectInteractiveDeep(node.shadowRoot, elements, seen);
      }
    }
  }

  function extractTextDeep(root) {
    const chunks = [];
    let hasShadow = false;
    const walk = (node) => {
      if (!node || chunks.join("").length > 8000) return;
      if (node.nodeType === 1) {
        if (node.id === "cocoa-browser-overlay-root") return;
        const tag = node.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return;
        const style = window.getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden") return;
        if (node.shadowRoot) {
          hasShadow = true;
          walk(node.shadowRoot);
        }
      } else if (node.nodeType === 3) {
        const t = node.textContent?.trim();
        if (t) chunks.push(t);
      }
      for (const child of node.childNodes || []) {
        walk(child);
      }
    };
    const bodyText = String(document.body?.innerText || "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (document.body) walk(document.body);
    const chosen = hasShadow && chunks.join(" ").length > bodyText.length ? chunks.join(" ") : bodyText;
    return chosen.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 6000);
  }

  function takeSnapshot() {
    refMap.clear();
    const elements = [];
    const seen = new Set();
    collectInteractiveDeep(document, elements, seen);

    return {
      url: location.href,
      title: document.title || "",
      isTopFrame: IS_TOP_FRAME,
      captchaDetected: detectCaptcha(),
      interactiveCount: elements.length,
      elements,
      text: extractTextDeep(document),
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
      if (!IS_TOP_FRAME) return { shown: false };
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

    if (action === "get_viewport") {
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        url: location.href,
        title: document.title || "",
      };
    }

    if (action === "visual_glide") {
      if (!IS_TOP_FRAME) return { ok: true };
      setBusy(true);
      const res = await glideToPoint(Number(params.x || 0), Number(params.y || 0), params.statusText || "", {
        ripple: Boolean(params.ripple),
        rect: params.rect || null,
      });
      if (params.keepBusy !== true) {
        setBusy(false);
        if (params.doneText) showStatus(params.doneText, 4000);
      }
      return res;
    }

    if (action === "visual_done") {
      if (!IS_TOP_FRAME) return { ok: true };
      setBusy(false);
      if (params.statusText) showStatus(params.statusText, 4000);
      return { ok: true };
    }

    if (action === "resolve_ref") {
      const el = getElByRef(params.ref);
      const r0 = el.getBoundingClientRect();
      const inView = r0.top >= 0 && r0.left >= 0 && r0.bottom <= window.innerHeight && r0.right <= window.innerWidth;
      if (!inView) el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      await waitStable(el);
      const point = findClickPoint(el);
      if (!point) throw new Error("Elemen tidak terlihat di layar (ukuran 0 atau di luar viewport).");
      const anchor = el.closest?.("a[href]");
      const anchorTarget = (anchor?.getAttribute("target") || "").toLowerCase();
      const openInNewTab = (anchor && anchorTarget && anchorTarget !== "_self" && anchorTarget !== "_top" && anchorTarget !== "_parent" && /^https?:/i.test(anchor.href))
        ? anchor.href
        : null;
      const label = (el.innerText || el.getAttribute("aria-label") || params.ref).replace(/\s+/g, " ").trim().slice(0, 40);
      return {
        x: point.x,
        y: point.y,
        rect: point.rect,
        covered: Boolean(point.covered),
        label,
        openInNewTab,
        isContentEditable: Boolean(el.isContentEditable),
        tag: el.tagName.toLowerCase(),
      };
    }

    if (action === "get_input_after") {
      const el = getElByRef(params.ref);
      return {
        inputAfter: el.isContentEditable
          ? (el.innerText || "").replace(/\s+/g, " ").trim()
          : (el.type === "password" ? (el.value ? "***" : "") : String(el.value || "")),
      };
    }

    if (action === "click") {
      if (!params.ref && params.x !== undefined && params.y !== undefined) {
        const cx = Math.round(Number(params.x));
        const cy = Math.round(Number(params.y));
        const hit = deepElementFromPoint(cx, cy) || document.body;
        const label = params.description || `(${cx},${cy})`;
        showStatus(`Mengklik: ${label}`, 12000);
        setBusy(true);
        try {
          await glideToPoint(cx, cy, `Mengklik: ${label}`, { ripple: true });
          dispatchHumanClick(hit, cx, cy, hit);
          await sleep(400);
          showStatus("Klik selesai", 4000);
          return { clicked: `${cx},${cy}`, ...takeSnapshot() };
        } finally {
          setBusy(false);
        }
      }
      const el = getElByRef(params.ref);
      const label = params.description || (el.innerText || el.getAttribute("aria-label") || params.ref).trim().slice(0, 35);
      showStatus(`Mengklik: ${label}`, 12000);
      setBusy(true);
      try {
        const { x, y, hit, coveredBy } = await glideCursorTo(el, `Mengklik: ${label}`);
        await playRipple(x, y);
        // Link target=_blank: event sintetis kena popup blocker. Biarkan background membuka tab baru
        // (dengan openerTabId), persis seperti manusia yang klik link lalu pindah ke tab barunya.
        const anchor = el.closest?.("a[href]");
        const anchorTarget = (anchor?.getAttribute("target") || "").toLowerCase();
        if (anchor && anchorTarget && anchorTarget !== "_self" && anchorTarget !== "_top" && anchorTarget !== "_parent" && /^https?:/i.test(anchor.href)) {
          showStatus("Membuka link di tab baru", 4000);
          return { clicked: params.ref, openInNewTab: anchor.href };
        }
        dispatchHumanClick(el, x, y, hit);
        await sleep(400);
        showStatus("Klik selesai", 4000);
        return {
          clicked: params.ref,
          ...(coveredBy ? { warning: `Titik klik tertutup ${coveredBy}; event dikirim langsung ke elemen target. Cek hasilnya di snapshot.` } : {}),
          ...takeSnapshot(),
        };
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
        const { x, y, hit } = await glideCursorTo(el, `Mengetik ke ${params.ref}...`);
        await playRipple(x, y);
        dispatchHumanClick(el, x, y, hit);
        if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus?.({ preventScroll: true });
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
