// 动效（2026-11-05）：只负责「怎么动」，不改任何业务状态。app.js 在关键时刻调用 window.ccMotion.*，
// 缺了这个文件也照常工作。系统开了「减少动画」时，所有会额外生成元素的效果直接跳过。
(function () {
  'use strict';
  const reduced = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const $ = (sel, root = document) => root.querySelector(sel);
  const restartClass = (el, cls) => { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); };

  // ── 01 导轨指示块 ──
  let railInd = null;
  function railTarget() {
    if ($('#theme-color-panel')?.classList.contains('open')) return $('#btn-theme-color');
    if ($('#rb-theme-panel')?.classList.contains('open')) return $('#btn-rb-theme');
    if (document.body.classList.contains('sidebar-open')) return $('#btn-rail-sessions');
    return null;
  }
  function rail() {
    const bar = $('#rail');
    if (!bar) return;
    if (!railInd || !railInd.isConnected) {
      railInd = document.createElement('span');
      railInd.className = 'wb-rail-ind';
      railInd.dataset.on = 'false';
      railInd.setAttribute('aria-hidden', 'true');
      bar.prepend(railInd);
    }
    const btn = railTarget();
    const visible = btn && btn.offsetParent && btn.getClientRects().length;
    if (!visible) { railInd.dataset.on = 'false'; return; }
    const size = railInd.offsetWidth || 36;
    const x = btn.offsetLeft + (btn.offsetWidth - size) / 2;
    const y = btn.offsetTop + (btn.offsetHeight - size) / 2;
    const wasOn = railInd.dataset.on === 'true';
    // 从隐藏到出现：先跳到位置再放大，不从上一次的位置斜着飞过来
    if (!wasOn) { railInd.classList.add('wb-jump'); void railInd.offsetWidth; }
    railInd.style.setProperty('--wb-x', x + 'px');
    railInd.style.setProperty('--wb-y', y + 'px');
    if (!wasOn) { void railInd.offsetWidth; railInd.classList.remove('wb-jump'); }
    railInd.dataset.on = 'true';
  }
  // 两个主题面板由各自的按钮和「点别处」开关，点击和按键之后量一次就够
  const railSoon = () => requestAnimationFrame(rail);
  document.addEventListener('click', railSoon, true); // 捕获阶段：主题按钮自己 stopPropagation
  document.addEventListener('keydown', railSoon);
  window.addEventListener('resize', railSoon);

  // ── 02 会话抽屉 ──
  let drawerTimer = null;
  let sessionHl = null;
  function drawer(open) {
    rail();
    const sidebar = $('#sidebar');
    if (!sidebar) return;
    if (!open) { if (sessionHl) sessionHl.dataset.on = 'false'; return; }
    if (reduced()) return;
    const rows = [...sidebar.querySelectorAll('#session-list .session-item')].filter(el => el.offsetHeight > 0);
    rows.forEach((el, i) => el.style.setProperty('--wb-i', String(Math.min(i, 14))));
    restartClass(sidebar, 'wb-drawer-enter');
    clearTimeout(drawerTimer);
    drawerTimer = setTimeout(() => sidebar.classList.remove('wb-drawer-enter'), 1100);
  }
  function setupSessionHover() {
    const list = $('#session-list');
    if (!list) return;
    sessionHl = document.createElement('span');
    sessionHl.className = 'wb-session-hl';
    sessionHl.dataset.on = 'false';
    sessionHl.setAttribute('aria-hidden', 'true');
    list.prepend(sessionHl);
    list.addEventListener('pointerover', (event) => {
      const row = event.target.closest?.('.session-item');
      if (!row || !list.contains(row) || !sessionHl.isConnected) return;
      const lr = list.getBoundingClientRect(), rr = row.getBoundingClientRect();
      const first = sessionHl.dataset.on !== 'true';
      if (first) { sessionHl.classList.add('wb-jump'); void sessionHl.offsetWidth; }
      sessionHl.style.width = rr.width + 'px';
      sessionHl.style.height = rr.height + 'px';
      sessionHl.style.setProperty('--wb-x', (rr.left - lr.left + list.scrollLeft) + 'px');
      sessionHl.style.setProperty('--wb-y', (rr.top - lr.top + list.scrollTop) + 'px');
      if (first) { void sessionHl.offsetWidth; sessionHl.classList.remove('wb-jump'); }
      sessionHl.dataset.on = 'true';
      list.classList.add('wb-hl-on');
    });
    list.addEventListener('pointerleave', () => { sessionHl.dataset.on = 'false'; list.classList.remove('wb-hl-on'); });
    // 列表重新渲染时高亮块可能被清掉，补回来
    new MutationObserver(() => { if (!sessionHl.isConnected) list.prepend(sessionHl); }).observe(list, { childList: true });
  }

  // ── 03 发送：波纹 + 文字从输入框飞成气泡 ──
  let pendingSend = null;
  function armSend(text, input) {
    if (!input) return;
    const style = getComputedStyle(input);
    pendingSend = { text, at: performance.now(), rect: input.getBoundingClientRect(), font: style.font, color: style.color, padTop: parseFloat(style.paddingTop) || 0 };
  }
  function ripple(btn) {
    if (reduced() || !btn || !btn.isConnected || !btn.offsetWidth) return;
    const r = btn.getBoundingClientRect();
    const size = Math.max(r.width, r.height);
    const dot = document.createElement('span');
    dot.className = 'wb-ripple';
    Object.assign(dot.style, { width: size + 'px', height: size + 'px', left: (r.width - size) / 2 + 'px', top: (r.height - size) / 2 + 'px' });
    btn.appendChild(dot);
    const done = () => dot.remove();
    dot.addEventListener('animationend', done);
    setTimeout(done, 700);
  }
  function flyIntoBubble(bubble, content) {
    const p = pendingSend;
    pendingSend = null;
    if (!p || reduced() || !bubble?.isConnected) return;
    // 只认刚从输入框发出去的这一条：排队很久才发出的、别处来的都不飞
    if (performance.now() - p.at > 4000 || p.text !== content) return;
    const textEl = [...bubble.children].find(c => c.tagName === 'DIV' && !c.classList.contains('image-attachments') && !c.classList.contains('msg-label')) || bubble;
    const to = textEl.getBoundingClientRect();
    const fromTop = p.rect.top + p.padTop;
    const fly = document.createElement('div');
    fly.className = 'wb-fly';
    fly.setAttribute('aria-hidden', 'true');
    fly.textContent = String(content).split('\n')[0];
    Object.assign(fly.style, { left: p.rect.left + 'px', top: fromTop + 'px', font: p.font, color: p.color, maxWidth: Math.max(120, Math.min(p.rect.width, to.width || p.rect.width)) + 'px' });
    document.body.appendChild(fly);
    bubble.style.opacity = '0';
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      fly.remove();
      bubble.style.opacity = '';
      bubble.animate([
        { transform: 'scale(.94)', opacity: .5 },
        { transform: 'scale(1.02)', opacity: 1, offset: .6 },
        { transform: 'none', opacity: 1 },
      ], { duration: 300, easing: 'ease-out' });
    };
    const motion = fly.animate([
      { transform: 'none' },
      { transform: `translate(${to.left - p.rect.left}px, ${to.top - fromTop}px)` },
    ], { duration: 460, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' });
    motion.onfinish = finish;
    setTimeout(finish, 700);
  }

  // ── 04 流式文字：新到的那一段包一层，从轻微模糊淡入 ──
  function fadeTail(root, count) {
    if (!root || !(count > 0) || reduced()) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let last = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.data.trim()) last = node;
    if (!last) return;
    const k = Math.min(count, last.data.length);
    const tail = k === last.data.length ? last : last.splitText(last.data.length - k);
    const span = document.createElement('span');
    span.className = 'wb-chunk';
    tail.replaceWith(span);
    span.appendChild(tail);
  }

  // ── 06 工具 ──
  function toolDone(tool) {
    if (!tool) return;
    const svg = tool.querySelector('.tool-check svg');
    if (svg) {
      svg.querySelectorAll('polyline, path, line, circle').forEach(p => p.setAttribute('pathLength', '1'));
      svg.classList.add('wb-draw');
    }
    restartClass(tool, 'wb-done-flash');
    setTimeout(() => tool.classList.remove('wb-done-flash'), 1000);
  }
  function reveal(els) {
    if (reduced() || !els.length) return;
    els.forEach((el, i) => { el.style.setProperty('--wb-i', String(Math.min(i, 12))); restartClass(el, 'wb-reveal'); });
    setTimeout(() => els.forEach(el => el.classList.remove('wb-reveal')), 400 + els.length * 40);
  }

  // ── 08 Ctrl+K ──
  let qsTimer = null;
  function quickSwitch(el, open) {
    if (!el) return;
    clearTimeout(qsTimer);
    if (!open) { el.classList.remove('wb-opening', 'wb-stagger'); return; }
    restartClass(el, 'wb-opening');
    el.classList.add('wb-stagger');
    qsTimer = setTimeout(() => el.classList.remove('wb-stagger'), 600);
  }

  // ── 09 开始页卡片倾斜 + 反光 ──
  function setupStartTilt() {
    const box = $('#empty-state');
    if (!box) return;
    box.addEventListener('mousemove', (event) => {
      const card = event.target.closest?.('.start-can-item');
      if (!card || reduced()) return;
      const r = card.getBoundingClientRect();
      const x = (event.clientX - r.left) / r.width, y = (event.clientY - r.top) / r.height;
      card.style.transform = `perspective(700px) rotateY(${((x - .5) * 7).toFixed(2)}deg) rotateX(${((.5 - y) * 7).toFixed(2)}deg) translateY(-2px)`;
      card.style.setProperty('--wb-gx', (x * 100).toFixed(1) + '%');
      card.style.setProperty('--wb-gy', (y * 100).toFixed(1) + '%');
      card.classList.add('wb-tilt');
    });
    box.addEventListener('mouseout', (event) => {
      const card = event.target.closest?.('.start-can-item');
      if (!card || card.contains(event.relatedTarget)) return;
      card.style.transform = '';
      card.classList.remove('wb-tilt');
    });
  }

  // ── 10 数字按位滚动 ──
  function rollText(el) {
    if (!el) return;
    const text = el.textContent;
    const prev = el._wbRoll;
    el._wbRoll = text;
    if (reduced() || !text) return;
    const chars = [...text];
    const before = prev ? [...prev] : null;
    const isDigit = c => c >= '0' && c <= '9';
    const sameShape = before && before.length === chars.length && before.every((c, i) => isDigit(c) === isDigit(chars[i]));
    const sr = document.createElement('span');
    sr.className = 'wb-sr';
    sr.textContent = text;
    const roll = document.createElement('span');
    roll.className = 'wb-roll';
    roll.setAttribute('aria-hidden', 'true');
    const digits = [];
    chars.forEach((c, i) => {
      const cell = document.createElement('span');
      if (isDigit(c)) {
        cell.className = 'wb-roll-d';
        cell.style.setProperty('--d', sameShape ? before[i] : c);
        digits.push([cell, c]);
      } else {
        cell.className = 'wb-roll-c';
        cell.dataset.c = c;
      }
      roll.appendChild(cell);
    });
    el.replaceChildren(sr, roll);
    if (sameShape) requestAnimationFrame(() => requestAnimationFrame(() => digits.forEach(([cell, c]) => cell.style.setProperty('--d', c))));
  }

  // ── 11 切换会话：旧内容的影子往左淡出，新内容从右边滑进 ──
  let ghostAt = 0;
  function ghostOut(container) {
    if (reduced() || !container) return;
    const cr = container.getBoundingClientRect();
    if (!cr.height || !cr.width) return;
    const items = [...container.children].filter((el) => {
      if (el.id === 'thinking-indicator' || !el.getClientRects().length) return false;
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.bottom > cr.top && r.top < cr.bottom;
    }).slice(-20);
    if (!items.length) return;
    const ghost = document.createElement('div');
    ghost.className = 'wb-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    Object.assign(ghost.style, { left: cr.left + 'px', top: cr.top + 'px', width: cr.width + 'px', height: cr.height + 'px' });
    for (const el of items) {
      const r = el.getBoundingClientRect();
      const copy = el.cloneNode(true);
      copy.removeAttribute('id');
      copy.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'));
      Object.assign(copy.style, { position: 'absolute', left: (r.left - cr.left) + 'px', top: (r.top - cr.top) + 'px', width: r.width + 'px', margin: '0', animation: 'none' });
      ghost.appendChild(copy);
    }
    document.body.appendChild(ghost);
    ghostAt = performance.now();
    const done = () => ghost.remove();
    ghost.animate([
      { opacity: 1, transform: 'none', filter: 'none' },
      { opacity: 0, transform: 'translateX(-28px)', filter: 'blur(4px)' },
    ], { duration: 320, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' }).onfinish = done;
    setTimeout(done, 700);
  }
  function switchIn(container) {
    if (!container || reduced() || !ghostAt || performance.now() - ghostAt > 3000) return;
    ghostAt = 0;
    const items = [...container.children].filter(el => el.classList.contains('message')).slice(-14);
    items.forEach((el, i) => { el.style.setProperty('--wb-i', String(i)); el.classList.add('wb-sw'); });
    container.classList.add('wb-switch-in');
    setTimeout(() => { container.classList.remove('wb-switch-in'); items.forEach(el => el.classList.remove('wb-sw')); }, 900);
  }

  // ── 12 权限请求：对话区变暗 ──
  function setupPermissionDim() {
    const dialog = $('#permission-dialog'), main = $('#main');
    if (!dialog || !main) return;
    const dim = document.createElement('div');
    dim.className = 'wb-dim';
    dim.dataset.on = 'false';
    dim.setAttribute('aria-hidden', 'true');
    document.body.appendChild(dim);
    const place = () => {
      const r = main.getBoundingClientRect();
      Object.assign(dim.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    };
    const sync = () => {
      const on = dialog.style.display === 'block';
      if (on) place();
      dim.dataset.on = String(on);
      document.body.classList.toggle('wb-perm-on', on);
    };
    new MutationObserver(sync).observe(dialog, { attributes: true, attributeFilter: ['style'] });
    window.addEventListener('resize', () => { if (dim.dataset.on === 'true') place(); });
    sync();
  }

  setupSessionHover();
  setupStartTilt();
  setupPermissionDim();
  rail();

  window.ccMotion = { rail, drawer, armSend, ripple, flyIntoBubble, fadeTail, toolDone, reveal, quickSwitch, rollText, ghostOut, switchIn };
})();
