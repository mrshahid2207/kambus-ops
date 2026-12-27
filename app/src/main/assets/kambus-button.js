// A button shows what happens to its request: it closes to a turning ring, and the ring
// becomes a check mark when the server has said yes. After a refusal the button comes back.
// It works for every button by itself: the pressed button belongs to the change that is sent
// next. Buttons are never edited; a copy of their shape is drawn on top.
(function () {
  "use strict";
  if (window.KambusButton || typeof window.fetch !== "function") return;

  const LINK_MS = 8000;     // a press and its request: the phone may ask for the location first
  const SPIN_MS = 450;      // shorter would only flicker
  const DONE_MS = 900;
  const SETTLE_MS = 120;    // time for a second request of the same press
  const SLOW_MS = 6000;
  // Sent by the app itself, or only asking: nothing the person waits for.
  const QUIET = /\/(location|device-token|read|read-all|logout|check|check-route|preview|calculate-recipients|scan-pass|ai\/[^?]*)\/?(\?|$)|[?&]dry_run=(true|1)/;

  let pressed = null;

  function addStyle() {
    if (document.getElementById("kambusButtonStyle")) return;
    const style = document.createElement("style");
    style.id = "kambusButtonStyle";
    style.textContent = `
[data-kb-busy]{opacity:0!important;transition:none!important}
.kb{position:fixed;z-index:10050;display:flex;align-items:center;justify-content:center}
.kb-shape{display:grid;place-items:center;flex:none;box-sizing:border-box;transition:width .26s cubic-bezier(.3,.8,.3,1),height .26s,border-radius .26s,background-color .2s,opacity .2s}
.kb svg{width:62%;height:62%;overflow:visible;transition:opacity .15s}
.kb circle,.kb path{fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:2.6}
.kb .kb-track{opacity:.25}
.kb .kb-arc{stroke-dasharray:18 57;transform-origin:12px 12px;animation:kb-turn .8s linear infinite}
.kb path{stroke-dasharray:18;stroke-dashoffset:18;stroke-width:3}
.kb-done .kb-shape{background-color:#1f8a5b!important;color:#fff!important}
.kb-done .kb-arc,.kb-done .kb-track{opacity:0;animation:none}
.kb-done path{stroke-dashoffset:0;transition:stroke-dashoffset .3s ease-out .08s}
.kb-done svg{animation:kb-pop .34s ease-out}
.kb-back svg{opacity:0}
.kb-gone .kb-shape{opacity:0}
.kb-slow::after{content:"Still working\\2026";position:absolute;top:calc(50% + 28px);white-space:nowrap;padding:4px 10px;border-radius:99px;background:#173541;color:#fff;font:600 12px/1.4 system-ui,sans-serif}
@keyframes kb-turn{to{transform:rotate(360deg)}}
@keyframes kb-pop{0%{transform:scale(.6)}60%{transform:scale(1.15)}100%{transform:scale(1)}}
@media (prefers-reduced-motion:reduce){.kb-shape,.kb path,.kb-done svg{transition:none!important;animation:none!important}.kb .kb-arc{animation-duration:2.4s}}`;
    document.head.appendChild(style);
  }

  function draw(button) {
    const box = button.getBoundingClientRect();
    if (!button.isConnected || box.width < 1 || box.height < 1) return null;
    addStyle();
    const look = getComputedStyle(button);
    const clear = /^(transparent|rgba\(.*, 0\))$/.test(look.backgroundColor);
    const size = Math.max(26, Math.min(box.height, box.width, 48));
    const covers = box.height <= 72;  // a large tile stays readable under the ring
    const cover = document.createElement("div");
    cover.className = "kb";
    cover.setAttribute("aria-hidden", "true");
    cover.innerHTML = '<div class="kb-shape"><svg viewBox="0 0 24 24"><circle class="kb-track" cx="12" cy="12" r="12"/><circle class="kb-arc" cx="12" cy="12" r="12"/><path d="M6.2 12.6l4 4 7.8-8.6"/></svg></div>';
    const shape = cover.firstChild;
    shape.style.backgroundColor = clear || !covers ? "#173541" : look.backgroundColor;
    shape.style.color = clear || !covers ? "#fff" : look.color;
    const full = () => {
      shape.style.width = covers && !clear ? box.width + "px" : size + "px";
      shape.style.height = covers && !clear ? box.height + "px" : size + "px";
      shape.style.borderRadius = covers && !clear ? look.borderTopLeftRadius : "50%";
    };
    full();
    let frame = 0;
    const follow = () => {
      // The dialog may close with its button: then the mark stays where the button was.
      const now = button.isConnected ? button.getBoundingClientRect() : null;
      const at = now && now.width ? now : follow.last || box;
      follow.last = at;
      cover.style.cssText = `left:${at.left}px;top:${at.top}px;width:${at.width}px;height:${at.height}px`;
      frame = requestAnimationFrame(follow);
    };
    follow();
    document.body.appendChild(cover);
    if (covers) button.setAttribute("data-kb-busy", "");
    button.setAttribute("aria-busy", "true");
    shape.getBoundingClientRect();
    shape.style.width = shape.style.height = size + "px";
    shape.style.borderRadius = "50%";
    const slow = setTimeout(() => cover.classList.add("kb-slow"), SLOW_MS);
    const release = () => { button.removeAttribute("data-kb-busy"); button.removeAttribute("aria-busy"); };
    const remove = () => { cancelAnimationFrame(frame); cover.remove(); };
    return {
      finish(good) {
        clearTimeout(slow);
        cover.classList.remove("kb-slow");
        if (good) {
          cover.classList.add("kb-done");
          setTimeout(() => { release(); cover.classList.add("kb-gone"); setTimeout(remove, 220); }, DONE_MS);
        } else {
          cover.classList.add("kb-back");
          full();
          setTimeout(() => { release(); remove(); }, 260);
        }
      }
    };
  }

  function track(action, answer) {
    if (!action.open) { action.open = true; action.good = true; }
    if (!action.waiting) action.good = true;  // a new round: the last one decides
    action.waiting += 1;
    clearTimeout(action.settle);
    if (!action.mark) { action.mark = draw(action.button); action.since = Date.now(); }
    answer.then(r => r.ok, () => false).then(good => {
      action.waiting -= 1;
      action.good = action.good && good;
      if (action.waiting) return;
      action.settle = setTimeout(() => {
        if (pressed === action) pressed = null;
        if (action.mark) action.mark.finish(action.good);
      }, Math.max(SETTLE_MS, SPIN_MS - (Date.now() - action.since)));
    });
  }

  document.addEventListener("click", event => {
    const target = event.target.closest ? event.target : null;
    if (!target || target.closest("#kambusToastRegion")) return;
    const button = target.closest("button, [role=button], input[type=submit], input[type=button]");
    if (target.closest("#kambusSheet")) {  // "Are you sure?" belongs to the button that asked
      if (!button) return;
      if (/Cancel$/.test(button.id)) pressed = null;
      else if (pressed) pressed.at = Date.now();
      return;
    }
    pressed = button && !button.closest("[data-no-check]") ? { button, at: Date.now(), waiting: 0 } : null;
  }, true);
  // A list or a tick box that saves by itself is not the button pressed before it.
  document.addEventListener("change", event => {
    if (pressed && !pressed.waiting && !event.target.closest("#kambusSheet")) pressed = null;
  }, true);

  const send = window.fetch;
  window.fetch = function (input, options) {
    const answer = send.apply(this, arguments);
    try {
      const method = String((options && options.method) || (input && input.method) || "GET").toUpperCase();
      const url = String((input && input.url) || input);
      const action = pressed;
      if (action && method !== "GET" && method !== "HEAD" && !QUIET.test(url) &&
          (action.waiting || action.open || Date.now() - action.at < LINK_MS)) track(action, answer);
    } catch (error) { console.error("Button mark:", error); }  // never in the way of the request
    return answer;
  };

  window.KambusButton = true;
})();
