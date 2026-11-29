(function () {
  'use strict';

  var STORAGE_KEY = 'ccgadesktop-rb-theme';

  var FALLBACK_THEMES = [
    { id: '100ly', name: '100光年', mode: 'dark', primary: '#8fc7ff', accent: '#cceeff', image: 'rb-theme-100ly.webp', imageOpacity: 0.92, overlayOpacity: 0.18, panelOpacity: 0.60, panelBlur: 28, claudeBubbleOpacity: 0.60, userBubbleOpacity: 0.60, bubbleColor: '#8fc7ff' },
    { id: 'xianjian', name: '仙剑问情', mode: 'dark', primary: '#34b7f9', accent: '#66f5ff', image: 'rb-theme-xianjian.webp', imageOpacity: 1.0, overlayOpacity: 0.08, panelOpacity: 0.55, panelBlur: 12, claudeBubbleOpacity: 0.55, userBubbleOpacity: 0.55, bubbleColor: '#34b7f9' },
    { id: 'xueling', name: '雪岭静境', mode: 'dark', primary: '#5e70b0', accent: '#8fa0d4', image: 'rb-theme-xueling.webp', imageOpacity: 0.90, overlayOpacity: 0.34, panelOpacity: 0.65, panelBlur: 20, claudeBubbleOpacity: 0.65, userBubbleOpacity: 0.65, bubbleColor: '#5e70b0' },
    { id: 'diaoyu', name: '闲来垂钓', mode: 'light', primary: '#748c8a', accent: '#a0b2ae', image: 'rb-theme-diaoyu.webp', imageOpacity: 0.98, overlayOpacity: 0.03, panelOpacity: 0.72, panelBlur: 0, claudeBubbleOpacity: 0.72, userBubbleOpacity: 0.72, bubbleColor: '#748c8a' }
  ];

  var currentThemes = [];
  var activeId = null;

  function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }
  function num(v, d) { var n = parseFloat(v); return isNaN(n) ? d : n; }
  function int(v, d) { var n = parseInt(v, 10); return isNaN(n) ? d : n; }
  function hexToRgb(hex) {
    var h = (hex || '').replace('#', '');
    if (h.length === 3) h = h.split('').map(function (ch) { return ch + ch; }).join('');
    var n = parseInt(h, 16);
    if (isNaN(n)) return { r: 143, g: 199, b: 255 };
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function ensureBgLayers() {
    if (!document.getElementById('rb-bg-image')) {
      var img = document.createElement('div');
      img.id = 'rb-bg-image';
      document.body.appendChild(img);
    }
    if (!document.getElementById('rb-bg-overlay')) {
      var ov = document.createElement('div');
      ov.id = 'rb-bg-overlay';
      document.body.appendChild(ov);
    }
  }

  function findTheme(id) {
    for (var i = 0; i < currentThemes.length; i++) {
      if (currentThemes[i].id === id) return currentThemes[i];
    }
    return currentThemes[0] || null;
  }

  function applyTheme(theme) {
    if (!theme) return;
    ensureBgLayers();

    var imageOpacity = clamp(num(theme.imageOpacity, 0.92), 0, 1);
    var overlayOpacity = clamp(num(theme.overlayOpacity, 0.18), 0, 1);
    var panelOpacity = clamp(num(theme.panelOpacity, 0.60), 0.10, 0.95);
    var panelBlur = Math.max(0, int(theme.panelBlur, 28));
    var dark = theme.mode !== 'light';

    var s = document.documentElement.style;
    s.setProperty('--rb-bg-image', 'url("' + theme.image + '")');
    s.setProperty('--rb-bg-opacity', imageOpacity.toFixed(3));
    s.setProperty('--rb-bg-overlay', dark
      ? 'rgba(10,13,18,' + overlayOpacity.toFixed(3) + ')'
      : 'rgba(244,246,251,' + overlayOpacity.toFixed(3) + ')');
    s.setProperty('--blur', panelBlur + 'px');
    s.setProperty('--glass-bg', dark
      ? 'rgba(14,18,26,' + panelOpacity.toFixed(3) + ')'
      : 'rgba(255,255,255,' + panelOpacity.toFixed(3) + ')');
    s.setProperty('--glass-border', dark
      ? 'rgba(255,255,255,' + clamp(panelOpacity * 0.18, 0.04, 0.40).toFixed(3) + ')'
      : 'rgba(255,255,255,' + clamp(panelOpacity * 0.60, 0.20, 0.80).toFixed(3) + ')');
    s.setProperty('--surface', dark
      ? 'rgba(22,27,35,' + clamp(panelOpacity + 0.10, 0, 1).toFixed(3) + ')'
      : 'rgba(255,255,255,' + clamp(panelOpacity + 0.10, 0, 1).toFixed(3) + ')');
    s.setProperty('--surface-2', dark
      ? 'rgba(22,27,35,' + clamp(panelOpacity * 0.70, 0, 1).toFixed(3) + ')'
      : 'rgba(255,255,255,' + clamp(panelOpacity * 0.70, 0, 1).toFixed(3) + ')');
    s.setProperty('--bg-sidebar', dark
      ? 'rgba(13,17,23,' + clamp(panelOpacity + 0.08, 0, 1).toFixed(3) + ')'
      : 'rgba(255,255,255,' + clamp(panelOpacity + 0.08, 0, 1).toFixed(3) + ')');
    s.setProperty('--bg-input', dark
      ? 'rgba(18,23,30,' + clamp(panelOpacity + 0.16, 0, 1).toFixed(3) + ')'
      : 'rgba(255,255,255,' + clamp(panelOpacity + 0.16, 0, 1).toFixed(3) + ')');

    if (typeof window.applyTheme === 'function') {
      window.applyTheme(theme.mode);
    } else {
      document.documentElement.dataset.theme = theme.mode;
    }
    try { localStorage.setItem('ccgadesktop-theme', theme.mode); } catch (e) {}

    if (typeof window.applyThemeColors === 'function') {
      window.applyThemeColors({ primary: theme.primary, accent: theme.accent });
      if (typeof window.syncColorPanel === 'function') {
        window.syncColorPanel({ primary: theme.primary, accent: theme.accent });
      }
    } else {
      s.setProperty('--primary', theme.primary);
      s.setProperty('--accent', theme.accent);
      s.setProperty('--grad-primary', 'linear-gradient(135deg, ' + theme.primary + ' 0%, ' + theme.accent + ' 100%)');
    }

    var claudeBubbleOpacity = clamp(num(theme.claudeBubbleOpacity, 0.60), 0.05, 0.95);
    var userBubbleOpacity = clamp(num(theme.userBubbleOpacity, 0.60), 0.05, 0.95);
    var bubbleColor = theme.bubbleColor || theme.primary || '#8fc7ff';
    var bc = hexToRgb(bubbleColor);
    s.setProperty('--bg-bubble-user', 'linear-gradient(135deg, rgba(' + bc.r + ',' + bc.g + ',' + bc.b + ',' + userBubbleOpacity.toFixed(3) + '), rgba(' + Math.min(255, bc.r + 30) + ',' + Math.min(255, bc.g + 30) + ',' + Math.min(255, bc.b + 30) + ',' + userBubbleOpacity.toFixed(3) + '))');
    s.setProperty('--bubble-claude-bg', 'rgba(' + bc.r + ',' + bc.g + ',' + bc.b + ',' + claudeBubbleOpacity.toFixed(3) + ')');

    try { localStorage.setItem(STORAGE_KEY, theme.id); } catch (e) {}

    var cards = document.querySelectorAll('.rb-theme-card');
    for (var i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('active', cards[i].getAttribute('data-theme-id') === theme.id);
    }
  }

  function applyActive() {
    var t = findTheme(activeId) || currentThemes[0];
    if (t) applyTheme(t);
  }

  function buildChrome() {
    var actions = document.getElementById('rail-bottom') || document.querySelector('.topbar-actions');
    if (!actions || document.getElementById('btn-rb-theme')) return;

    var btn = document.createElement('button');
    btn.id = 'btn-rb-theme';
    btn.type = 'button';
    btn.title = '切换背景主题';
    btn.setAttribute('aria-label', '切换背景主题');
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="M21 15l-5-5L5 21"/></svg>';

    var themeColorBtn = document.getElementById('btn-theme-color');
    if (themeColorBtn) actions.insertBefore(btn, themeColorBtn);
    else actions.appendChild(btn);

    var panel = document.createElement('div');
    panel.id = 'rb-theme-panel';
    panel.innerHTML = '<div class="rb-theme-head">背景主题</div><div class="rb-theme-grid" id="rb-theme-grid"></div>';
    document.body.appendChild(panel);

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      panel.classList.toggle('open');
    });

    document.addEventListener('click', function (e) {
      if (panel.classList.contains('open') && !panel.contains(e.target) && !btn.contains(e.target)) {
        panel.classList.remove('open');
      }
    });
  }

  function renderThemes() {
    var grid = document.getElementById('rb-theme-grid');
    if (!grid) return;
    grid.innerHTML = '';

    currentThemes.forEach(function (theme) {
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'rb-theme-card';
      card.setAttribute('data-theme-id', theme.id);

      var img = document.createElement('img');
      img.className = 'rb-theme-thumb';
      img.src = theme.image;
      img.alt = theme.name;
      img.loading = 'lazy';
      card.appendChild(img);

      var name = document.createElement('div');
      name.className = 'rb-theme-name';
      name.textContent = theme.name;
      card.appendChild(name);

      var meta = document.createElement('div');
      meta.className = 'rb-theme-meta';
      var dot = document.createElement('span');
      dot.className = 'rb-theme-dot';
      dot.style.background = theme.dot || theme.primary || '#888';
      var mode = document.createElement('span');
      mode.className = 'rb-theme-mode';
      mode.textContent = theme.mode === 'light' ? '浅色' : '深色';
      meta.appendChild(dot);
      meta.appendChild(mode);
      card.appendChild(meta);

      card.addEventListener('click', function () {
        applyTheme(theme);
        var p = document.getElementById('rb-theme-panel');
        if (p) p.classList.remove('open');
      });

      grid.appendChild(card);
    });
  }

  function selectActiveTheme(configuredId) {
    var savedId = null;
    try { savedId = localStorage.getItem(STORAGE_KEY); } catch (e) {}
    // findTheme() falls back to the first entry, so validate IDs explicitly.
    var ids = currentThemes.map(function (theme) { return theme.id; });
    if (ids.indexOf(savedId) !== -1) return savedId;
    if (ids.indexOf(configuredId) !== -1) return configuredId;
    return currentThemes.length ? currentThemes[0].id : null;
  }

  function loadThemes() {
    buildChrome();

    fetch('rb-themes.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('bad status'); return r.json(); })
      .then(function (cfg) {
        currentThemes = (cfg && Array.isArray(cfg.themes) ? cfg.themes : []).filter(function (theme) {
          return theme && typeof theme.id === 'string' && theme.id;
        });
        if (!currentThemes.length) currentThemes = FALLBACK_THEMES;
        activeId = selectActiveTheme(cfg && cfg.active);
        renderThemes();
        applyActive();
      })
      .catch(function () {
        currentThemes = FALLBACK_THEMES;
        activeId = selectActiveTheme(FALLBACK_THEMES[0].id);
        renderThemes();
        applyActive();
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', loadThemes);
  } else {
    loadThemes();
  }

  // 供桌面 Theme Studio 实时预览调用
  window.__rbApplyTheme = function (theme) {
    if (!theme) return;
    applyTheme({
      id: theme.id || 'preview',
      name: theme.name || 'preview',
      mode: theme.mode || 'dark',
      primary: theme.primary || '#8fc7ff',
      accent: theme.accent || '#cceeff',
      image: theme.image || '',
      imageOpacity: theme.imageOpacity,
      overlayOpacity: theme.overlayOpacity,
      panelOpacity: theme.panelOpacity,
      panelBlur: theme.panelBlur, claudeBubbleOpacity: theme.claudeBubbleOpacity, userBubbleOpacity: theme.userBubbleOpacity, bubbleColor: theme.bubbleColor
    });
  };
  window.__rbShowPreviewBubbles = function () {
    var msgs = document.getElementById('messages');
    var empty = document.getElementById('empty-state');
    var input = document.getElementById('input-area');
    if (!msgs || msgs.getAttribute('data-rb-preview') === '1') return;
    msgs.setAttribute('data-rb-preview', '1');
    msgs.style.display = 'flex';
    if (empty) empty.style.display = 'none';
    if (input) input.style.display = 'block';

    var user = document.createElement('div');
    user.className = 'message user';
    user.innerHTML = '<div class="msg-label">你</div><p>帮我看看这个主题效果怎么样？</p>';

    var claude = document.createElement('div');
    claude.className = 'message claude';
    claude.innerHTML = '<div class="msg-label">Claude</div><p>这是预览气泡，用来查看气泡透明度和模糊效果。</p>';

    msgs.appendChild(user);
    msgs.appendChild(claude);
  };})();