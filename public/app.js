/* Lensa — aplikasi chat AI dengan foto, ditenagai OpenCode.
   Semua state disimpan di browser; server hanya meneruskan ke OpenCode. */
(() => {
  'use strict';

  const MD = window.LensaMD;
  const IMG = window.LensaImages;
  const LS_MODEL = 'lensa.model.v1';
  const LS_LAST = 'lensa.last.v1';
  const POLL_MS = 800;
  const MAX_IMAGES = 4;

  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));

  const els = {
    app: $('#app'),
    sidebar: $('#sidebar'),
    sidebarScrim: $('#sidebarScrim'),
    sidebarCloseBtn: $('#sidebarCloseBtn'),
    menuBtn: $('#menuBtn'),
    brandHome: $('#brandHome'),
    newChatBtn: $('#newChatBtn'),
    refreshChatsBtn: $('#refreshChatsBtn'),
    chatList: $('#chatList'),
    sidebarEmpty: $('#sidebarEmpty'),
    statusBtn: $('#statusBtn'),
    statusDot: $('#statusDot'),
    statusTitle: $('#statusTitle'),
    statusSub: $('#statusSub'),
    aboutBtn: $('#aboutBtn'),
    chatTitle: $('#chatTitle'),
    renameBtn: $('#renameBtn'),
    deleteChatBtn: $('#deleteChatBtn'),
    chatMeta: $('#chatMeta'),
    liveDot: $('#liveDot'),
    modelSelect: $('#modelSelect'),
    visionPill: $('#visionPill'),
    banner: $('#banner'),
    bannerText: $('#bannerText'),
    bannerAction: $('#bannerAction'),
    messages: $('#messages'),
    emptyState: $('#emptyState'),
    messageList: $('#messageList'),
    suggestions: $('#suggestions'),
    typingRow: $('#typingRow'),
    typingLabel: $('#typingLabel'),
    typingSub: $('#typingSub'),
    scrollBottomBtn: $('#scrollBottomBtn'),
    composerShell: $('#composerShell'),
    imageTray: $('#imageTray'),
    composer: $('#composer'),
    promptInput: $('#promptInput'),
    attachBtn: $('#attachBtn'),
    cameraBtn: $('#cameraBtn'),
    sendBtn: $('#sendBtn'),
    stopBtn: $('#stopBtn'),
    composerHint: $('#composerHint'),
    visionHint: $('#visionHint'),
    fileInput: $('#fileInput'),
    cameraInput: $('#cameraInput'),
    lightbox: $('#lightbox'),
    lightboxImg: $('#lightboxImg'),
    lightboxCaption: $('#lightboxCaption'),
    lightboxCloseBtn: $('#lightboxCloseBtn'),
    modalBackdrop: $('#modalBackdrop'),
    modalCard: $('#modalCard'),
    toast: $('#toast'),
  };

  const state = {
    boot: null,
    bootOk: false,
    models: [],
    sessions: [],
    selectedModel: null,
    sessionId: '',
    session: null,
    messages: [],
    busy: false,
    sending: false,
    syncing: false,
    permissions: [],
    pendingPermissions: [],
    permissionKey: '',
    answeredPermissions: new Set(),
    images: [],
    imageEpoch: 0,
    imageLoading: 0,
    pendingPhotoPrompt: '',
    pollTimer: 0,
    pollInFlight: false,
    pollErrors: 0,
    settleTries: 0,
    modalOpen: false,
    modalDismissible: true,
    autoScroll: true,
    toastTimer: 0,
    toastHideTimer: 0,
    bannerAction: null,
    dragDepth: 0,
  };

  // -------------------------------------------------------------------------
  // API + util
  // -------------------------------------------------------------------------

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.name = 'ApiError';
      this.status = status || 0;
    }
  }

  async function api(method, path, body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 90000);
    try {
      const response = await fetch(path, {
        method: method,
        headers: body === undefined ? { Accept: 'application/json' } : {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store',
      });
      const raw = await response.text();
      let data = null;
      if (raw) {
        try {
          data = JSON.parse(raw);
        } catch (error) {
          data = null;
        }
      }
      if (!response.ok) {
        const message = (data && (data.error || data.detail)) || ('Permintaan gagal (' + response.status + ').');
        throw new ApiError(String(message), response.status);
      }
      return data || {};
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error && error.name === 'AbortError') {
        throw new ApiError('Permintaan terlalu lama. Coba lagi.', 0);
      }
      throw new ApiError('Tidak bisa terhubung ke server Lensa. Pastikan server masih berjalan.', 0);
    } finally {
      clearTimeout(timer);
    }
  }

  function friendlyError(error) {
    if (!error) return 'Terjadi kesalahan.';
    if (error instanceof ApiError) return error.message;
    return String(error.message || error);
  }

  function escapeHtml(value) {
    return MD ? MD.escapeHtml(value) : String(value == null ? '' : value);
  }

  function formatTime(ms) {
    if (!ms) return '';
    try {
      return new Intl.DateTimeFormat('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(ms));
    } catch (error) {
      return '';
    }
  }

  function relativeTime(ms) {
    if (!ms) return '';
    const diff = Date.now() - Number(ms);
    if (diff < 60 * 1000) return 'baru saja';
    if (diff < 60 * 60 * 1000) return Math.max(1, Math.floor(diff / 60000)) + ' mnt';
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' j';
    if (diff < 7 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + ' hr';
    try {
      return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short' }).format(new Date(ms));
    } catch (error) {
      return '';
    }
  }

  function refString(model) {
    if (!model) return '';
    return String(model.providerID || '') + '/' + String(model.id || '');
  }

  function parseRef(value) {
    const text = String(value || '');
    const slash = text.indexOf('/');
    if (slash <= 0 || slash === text.length - 1) return null;
    return { providerID: text.slice(0, slash), id: text.slice(slash + 1) };
  }

  function findModel(ref) {
    if (!ref) return null;
    return state.models.find(
      (model) => model.providerID === ref.providerID && model.id === ref.id
    ) || null;
  }

  function findModelByValue(value) {
    const ref = parseRef(value);
    return findModel(ref);
  }

  function modelDisplayName(ref) {
    const model = ref && findModel(ref);
    if (model) return model.name;
    if (ref && ref.id) return ref.id;
    return 'OpenCode';
  }

  function isVision(model) {
    return !!(model && model.vision);
  }

  function saveModelPreference(model) {
    try {
      if (model) localStorage.setItem(LS_MODEL, refString(model));
      else localStorage.removeItem(LS_MODEL);
    } catch (error) { /* localStorage bisa diblokir */ }
  }

  function saveLastSession(id) {
    try {
      if (id) localStorage.setItem(LS_LAST, id);
      else localStorage.removeItem(LS_LAST);
    } catch (error) { /* abaikan */ }
  }

  function lastSession() {
    try {
      return localStorage.getItem(LS_LAST) || '';
    } catch (error) {
      return '';
    }
  }

  function savedModel() {
    try {
      return parseRef(localStorage.getItem(LS_MODEL) || '');
    } catch (error) {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Status, toast, banner
  // -------------------------------------------------------------------------

  function setStatus(kind, title, sub) {
    els.statusDot.className = 'status-dot' + (kind ? ' ' + kind : '');
    els.statusTitle.textContent = title;
    els.statusSub.textContent = sub || '';
  }

  function showToast(message, type, duration) {
    clearTimeout(state.toastTimer);
    clearTimeout(state.toastHideTimer);
    els.toast.textContent = message;
    els.toast.className = 'toast' + (type ? ' ' + type : '');
    els.toast.hidden = false;
    requestAnimationFrame(() => els.toast.classList.add('show'));
    state.toastTimer = setTimeout(() => {
      els.toast.classList.remove('show');
      state.toastHideTimer = setTimeout(() => {
        els.toast.hidden = true;
      }, 220);
    }, duration || 3400);
  }

  function showBanner(message, actionLabel, action) {
    els.bannerText.textContent = message;
    if (actionLabel && action) {
      els.bannerAction.hidden = false;
      els.bannerAction.textContent = actionLabel;
      state.bannerAction = action;
    } else {
      els.bannerAction.hidden = true;
      state.bannerAction = null;
    }
    els.banner.hidden = false;
  }

  function hideBanner() {
    els.banner.hidden = true;
    els.bannerAction.hidden = true;
    state.bannerAction = null;
  }

  // -------------------------------------------------------------------------
  // Model
  // -------------------------------------------------------------------------

  function setSelectedModel(model, options) {
    if (!model) return;
    const opts = options || {};
    state.selectedModel = {
      providerID: model.providerID,
      id: model.id,
      name: model.name || model.id,
      vision: !!model.vision,
    };
    if (els.modelSelect) {
      const value = refString(state.selectedModel);
      if (value) {
        els.modelSelect.value = value;
        if (els.modelSelect.value !== value) {
          // Model tidak ada di daftar (mis. sudah deprecated): tambahkan opsi.
          const option = document.createElement('option');
          option.value = value;
          option.textContent = state.selectedModel.name;
          els.modelSelect.appendChild(option);
          els.modelSelect.value = value;
        }
      }
    }
    if (opts.persist) saveModelPreference(state.selectedModel);
    updateVisionUI();
    updateComposer();
  }

  function renderModels() {
    if (!els.modelSelect) return;
    const vision = state.models.filter((model) => model.vision);
    const textOnly = state.models.filter((model) => !model.vision);
    const groups = [
      { label: 'Bisa melihat foto', models: vision },
      { label: 'Teks saja', models: textOnly },
    ];
    let html = '';
    groups.forEach((group) => {
      if (!group.models.length) return;
      html += '<optgroup label="' + escapeHtml(group.label) + '">';
      group.models.forEach((model) => {
        html += '<option value="' + escapeHtml(refString(model)) + '">' +
          escapeHtml(model.name || model.id) + '</option>';
      });
      html += '</optgroup>';
    });
    if (!html) html = '<option value="">Tidak ada model</option>';
    els.modelSelect.innerHTML = html;
    if (state.selectedModel) {
      const value = refString(state.selectedModel);
      els.modelSelect.value = value;
      if (els.modelSelect.value !== value) els.modelSelect.selectedIndex = 0;
    }
    els.modelSelect.disabled = !state.bootOk || !state.models.length ||
      state.busy || state.sending || state.syncing;
  }

  function updateVisionUI() {
    const vision = isVision(state.selectedModel);
    if (els.visionPill) els.visionPill.hidden = !vision;
    const needsVision = state.images.length > 0 && !vision;
    if (els.visionHint) {
      els.visionHint.hidden = !needsVision;
      if (needsVision) {
        els.visionHint.innerHTML =
          'Model ini tidak bisa melihat foto. ' +
          '<button type="button" data-action="pick-vision">Pilih model foto</button>';
      } else {
        els.visionHint.textContent = '';
      }
    }
  }

  async function chooseFirstVisionModel() {
    const vision = state.models.find((model) => model.vision);
    if (!vision) {
      showToast('Tidak ada model yang bisa melihat foto.', 'error');
      return;
    }
    await changeModel(vision);
  }

  async function changeModel(model) {
    if (!model) return;
    if (state.busy || state.sending || state.syncing) {
      showToast('Tunggu jawaban selesai sebelum mengganti model.');
      renderModels();
      return;
    }
    const previous = state.selectedModel;
    setSelectedModel(model, { persist: true });
    if (!state.sessionId) return;
    const sessionId = state.sessionId;
    try {
      await api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/model', {
        model: { providerID: model.providerID, id: model.id },
      });
      if (state.sessionId !== sessionId) return;
      if (state.session) {
        state.session.model = { providerID: model.providerID, id: model.id };
      }
      showToast('Model diganti ke ' + (model.name || model.id) + '.');
    } catch (error) {
      if (state.sessionId === sessionId && previous) {
        setSelectedModel(previous, { persist: true });
      }
      showToast(friendlyError(error), 'error');
    }
  }

  // -------------------------------------------------------------------------
  // Sesi: judul, daftar, muat
  // -------------------------------------------------------------------------

  function sessionTitle(session) {
    const title = session && session.title ? String(session.title).trim() : '';
    return title || 'Percakapan baru';
  }

  function updateHeader() {
    const title = state.sessionId ? sessionTitle(state.session) : 'Percakapan baru';
    els.chatTitle.textContent = title;
    els.chatTitle.classList.toggle('clickable', !!state.sessionId);
    els.chatTitle.title = state.sessionId ? 'Klik untuk ganti judul' : '';
    els.chatTitle.tabIndex = state.sessionId ? 0 : -1;
    if (state.sessionId) {
      els.chatTitle.setAttribute('role', 'button');
    } else {
      els.chatTitle.removeAttribute('role');
    }
    els.renameBtn.hidden = !state.sessionId;
    els.deleteChatBtn.hidden = !state.sessionId;
    els.liveDot.classList.toggle('busy', state.busy);
    if (state.busy) {
      els.chatMeta.textContent = state.sending ? 'Mengirim pesan…' : 'AI sedang menjawab…';
    } else if (state.syncing) {
      els.chatMeta.textContent = 'Menyegarkan percakapan…';
    } else if (state.messages.length) {
      els.chatMeta.textContent = state.messages.length + ' pesan · siap membantu';
    } else {
      els.chatMeta.textContent = 'Siap membantu';
    }
    document.title = state.sessionId ? title + ' · Lensa' : 'Lensa — Chat AI dengan Foto';
  }

  function renderSessions() {
    const sessions = state.sessions || [];
    if (!sessions.length) {
      els.chatList.innerHTML = '';
      els.sidebarEmpty.hidden = false;
      return;
    }
    els.sidebarEmpty.hidden = true;
    let html = '';
    sessions.forEach((session) => {
      const active = session.id === state.sessionId ? ' active' : '';
      const title = session.title && String(session.title).trim()
        ? session.title
        : 'Tanpa judul';
      const busy = session.busy ? '<span class="chat-busy" title="Sedang menjawab"></span>' : '';
      html +=
        '<button class="chat-item' + active + '" type="button" data-session="' +
        escapeHtml(session.id) + '" title="' + escapeHtml(title) + '">' +
        '<span class="chat-item-icon"><svg class="ic"><use href="#i-image"/></svg></span>' +
        '<span class="chat-item-copy">' +
        '<span class="chat-item-title">' + escapeHtml(title) + '</span>' +
        '<span class="chat-item-meta">' + busy + '<span>' +
        escapeHtml(relativeTime(session.updated || session.created)) +
        '</span></span></span></button>';
    });
    els.chatList.innerHTML = html;
  }

  async function refreshSessions(showErrors) {
    try {
      const data = await api('GET', '/api/sessions', undefined, 45000);
      state.sessions = data.sessions || [];
      renderSessions();
      return state.sessions;
    } catch (error) {
      if (showErrors) showToast(friendlyError(error), 'error');
      return null;
    }
  }

  function updateHash(id) {
    const next = id ? '#/c/' + encodeURIComponent(id) : '#/';
    if (window.location.hash !== next) {
      history.replaceState(null, '', next);
    }
  }

  function sessionIdFromHash() {
    const match = /^#\/c\/([^/?#]+)/.exec(window.location.hash || '');
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch (error) {
      return '';
    }
  }

  function resetChat(options) {
    const opts = options || {};
    if (state.modalOpen) closeModal({ skipPermission: true });
    stopPolling();
    state.sessionId = '';
    state.session = null;
    state.messages = [];
    state.busy = false;
    state.sending = false;
    state.syncing = false;
    state.permissions = [];
    state.pendingPermissions = [];
    state.permissionKey = '';
    state.pollErrors = 0;
    state.autoScroll = true;
    clearImages();
    closeLightbox();
    els.messageList.innerHTML = '';
    els.emptyState.hidden = false;
    els.typingRow.hidden = true;
    els.scrollBottomBtn.hidden = true;
    updateHeader();
    updateComposer();
    renderSessions();
    saveLastSession('');
    if (!opts.keepHash) updateHash('');
    if (!opts.noFocus) els.promptInput.focus();
  }

  function newChat() {
    if (state.sending) {
      showToast('Tunggu sebentar, pesan sedang dikirim.');
      return;
    }
    if (state.modalOpen && !state.modalDismissible) return;
    if (state.pendingPermissions.length) {
      showToast('Selesaikan izin tool terlebih dahulu.');
      maybeShowPermission();
      return;
    }
    closeSidebar();
    if (state.modalOpen) closeModal({ skipPermission: true });
    resetChat();
    autosizeInput();
    refreshSessions(false);
  }

  async function loadSession(id, options) {
    if (!id) return;
    const opts = options || {};
    hideBanner();
    if (state.modalOpen) closeModal({ skipPermission: true });
    stopPolling();
    const switching = state.sessionId !== id;
    state.sessionId = id;
    state.session = null;
    state.messages = [];
    state.busy = false;
    state.syncing = false;
    state.pollErrors = 0;
    state.settleTries = 0;
    state.autoScroll = true;
    if (switching) {
      // Permintaan kirim milik percakapan lama tidak boleh memblokir
      // percakapan baru; jawabannya tetap tersimpan di sesi lama.
      state.sending = false;
      clearImages();
    }
    updateHash(id);
    saveLastSession(id);
    updateHeader();
    updateComposer();
    renderSessions();
    els.emptyState.hidden = true;
    els.messageList.innerHTML = '';
    els.typingRow.hidden = false;
    els.typingLabel.textContent = 'Memuat percakapan…';
    els.typingSub.textContent = 'Mengambil riwayat dari OpenCode.';

    try {
      const data = await api('GET', '/api/sessions/' + encodeURIComponent(id), undefined, 90000);
      if (state.sessionId !== id) return;
      applyChat(data, { forceScroll: !opts.keepScroll });
      if (state.busy) startPolling(300);
      else if (state.pendingPermissions.length) maybeShowPermission();
    } catch (error) {
      if (state.sessionId !== id) return;
      showToast(friendlyError(error), 'error');
      if (error instanceof ApiError && error.status === 404) {
        resetChat();
        await refreshSessions();
      } else {
        state.busy = false;
        els.typingRow.hidden = true;
        updateHeader();
        updateComposer();
        showBanner(friendlyError(error), 'Coba lagi', () => loadSession(id));
      }
    }
  }

  function applyChat(data, options) {
    const opts = options || {};
    state.session = data.session || null;
    state.messages = visibleMessages((data.messages || []).slice());
    state.busy = !!data.busy;
    state.permissions = usablePermissions(data.permissions);
    state.pendingPermissions = state.permissions.slice();
    state.permissionKey = state.pendingPermissions.map((item) => item.id).join(',');
    if (state.session && state.session.model && state.session.model.id) {
      const model = findModel(state.session.model);
      if (model) setSelectedModel(model, { persist: true });
    }
    updateHeader();
    renderMessages({ forceScroll: opts.forceScroll });
    renderTyping();
    updateComposer();
    if (state.busy) startPolling(250);
    if (state.pendingPermissions.length) maybeShowPermission();
  }

  function updateSessionSummary(session) {
    if (!session || !session.id) return;
    state.session = session;
    const index = state.sessions.findIndex((item) => item.id === session.id);
    if (index >= 0) {
      state.sessions[index] = Object.assign({}, state.sessions[index], session);
    } else if (state.sessionId === session.id) {
      state.sessions.unshift(session);
    }
  }

  // -------------------------------------------------------------------------
  // Render pesan
  // -------------------------------------------------------------------------

  function messageCreated(message) {
    return Number(message.created || 0) || 0;
  }

  function sortMessages() {
    state.messages.sort((a, b) => {
      const diff = messageCreated(a) - messageCreated(b);
      if (diff !== 0) return diff;
      if (a.role === b.role) return 0;
      return a.role === 'user' ? -1 : 1;
    });
  }

  function assistantHasContent(message) {
    return !!(
      message &&
      (message.text || message.reasoning || message.error ||
        (message.tools && message.tools.length))
    );
  }

  function visibleMessages(list) {
    return (list || []).filter(
      (message) => message.role !== 'assistant' || assistantHasContent(message) || !message.completed
    );
  }

  function renderMessages(options) {
    const opts = options || {};
    const wasNear = isNearBottom();
    els.messageList.innerHTML = '';
    state.messages.forEach((message) => {
      els.messageList.appendChild(buildMessage(message));
    });
    els.emptyState.hidden = state.messages.length > 0;
    renderTyping();
    if (opts.forceScroll || wasNear || opts.scroll) {
      state.autoScroll = true;
      scrollToBottom(false);
    } else {
      updateScrollButton();
    }
  }

  function buildMessage(message) {
    if (message.role === 'user') return buildUserMessage(message);
    return buildAssistantMessage(message);
  }

  function buildUserMessage(message) {
    const row = document.createElement('div');
    row.className = 'message user';
    row.dataset.id = message.id || '';
    row.dataset.role = 'user';

    const avatar = document.createElement('div');
    avatar.className = 'avatar user-avatar';
    avatar.textContent = 'A';
    row.appendChild(avatar);

    const bubble = document.createElement('div');
    bubble.className = 'bubble user-bubble';

    const text = String(message.text || '');
    if (text) {
      const paragraph = document.createElement('p');
      paragraph.className = 'user-text';
      paragraph.textContent = text;
      bubble.appendChild(paragraph);
    }

    const images = message.images || [];
    if (images.length) {
      const grid = document.createElement('div');
      grid.className = 'msg-images' + (images.length === 1 ? ' single' : '');
      images.forEach((image) => {
        const source = image.url || image.dataUrl || '';
        if (!source) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'msg-image';
        button.dataset.full = source;
        button.dataset.name = image.name || 'Foto';
        const img = document.createElement('img');
        img.src = source;
        img.alt = image.name || 'Foto yang dikirim';
        img.loading = 'lazy';
        button.appendChild(img);
        grid.appendChild(button);
      });
      if (grid.children.length) bubble.appendChild(grid);
    }

    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = formatTime(message.created);
    bubble.appendChild(time);
    row.appendChild(bubble);
    return row;
  }

  function assistantHeadHtml(message) {
    const modelName = message.model && (message.model.name || modelDisplayName(message.model));
    return (
      '<div class="msg-head">' +
      '<span class="msg-who">Lensa</span>' +
      (modelName ? '<span class="msg-model">' + escapeHtml(modelName) + '</span>' : '') +
      '<span class="dot"></span>' +
      '<time>' + escapeHtml(formatTime(message.created)) + '</time>' +
      '</div>'
    );
  }

  function buildAssistantMessage(message) {
    const row = document.createElement('div');
    row.className = 'message assistant';
    row.dataset.id = message.id || '';
    row.dataset.role = 'assistant';
    row.innerHTML =
      '<div class="avatar assistant-avatar">' +
      '<img src="/logo.svg" alt="" width="22" height="22"></div>' +
      '<div class="bubble assistant-bubble">' +
      assistantHeadHtml(message) +
      '<div class="assistant-content"></div>' +
      '</div>';
    updateAssistantElement(row, message);
    return row;
  }

  function toolStatusLabel(status) {
    if (status === 'completed') return 'selesai';
    if (status === 'error' || status === 'failed') return 'gagal';
    if (status === 'pending') return 'menunggu';
    if (status === 'streaming') return 'jalan';
    return 'jalan';
  }

  function updateAssistantElement(row, message) {
    const tools = message.tools || [];
    const text = String(message.text || '');
    const reasoning = String(message.reasoning || '');
    const error = String(message.error || '');
    const signature = [
      text.length,
      text.slice(-24),
      reasoning.length,
      message.completed ? '1' : '0',
      message.aborted ? 'aborted' : '',
      tools.map((tool) => tool.status).join(','),
      error,
    ].join('|');
    if (row.dataset.sig === signature) return;
    row.dataset.sig = signature;

    const openKeys = new Set();
    $$('details[data-k]', row).forEach((details) => {
      if (details.open) openKeys.add(details.dataset.k);
    });

    const content = $('.assistant-content', row);
    if (!content) return;

    const head = $('.msg-head', row);
    if (head) head.outerHTML = assistantHeadHtml(message);

    let html = '';

    if (reasoning) {
      html +=
        '<details class="reasoning" data-k="reasoning">' +
        '<summary>Proses berpikir</summary>' +
        '<div class="reasoning-body">' + escapeHtml(reasoning) + '</div>' +
        '</details>';
    }

    if (tools.length) {
      html += '<div class="tool-stack">';
      tools.forEach((tool) => {
        const status = String(tool.status || 'running');
        const safeStatus = ['running', 'completed', 'error', 'failed', 'pending'].includes(status)
          ? status
          : 'running';
        html +=
          '<details class="tool-chip ' + safeStatus + '" data-k="tool-' +
          escapeHtml(tool.id || tool.name) + '">' +
          '<summary><span class="tool-dot"></span>' +
          '<span class="tool-name">' + escapeHtml(tool.name || 'tool') + '</span>' +
          '<span class="tool-status">' + escapeHtml(toolStatusLabel(status)) + '</span></summary>' +
          '<div class="tool-input">' + escapeHtml(tool.input || '') + '</div>' +
          '</details>';
      });
      html += '</div>';
    }

    if (text) {
      let rendered;
      try {
        rendered = MD.render(text);
      } catch (error) {
        rendered = escapeHtml(text).replace(/\n/g, '<br>');
      }
      html += '<div class="md">' + rendered +
        (!message.completed ? '<span class="stream-caret"></span>' : '') + '</div>';
    }

    if (error) {
      const detail = message.aborted ? 'Jawaban dihentikan sebelum selesai.' : error;
      html += '<div class="msg-error"><strong>' +
        (message.aborted ? 'Dihentikan' : 'Gagal') + '</strong> ' +
        escapeHtml(detail) + '</div>';
    }

    content.innerHTML = html;
    $$('details[data-k]', row).forEach((details) => {
      if (openKeys.has(details.dataset.k)) details.open = true;
    });
  }

  function syncMessageDom() {
    const ids = new Set();
    state.messages.forEach((message) => {
      if (!message.id) return;
      ids.add(message.id);
      let row = els.messageList.querySelector('[data-id="' + cssEscape(message.id) + '"]');
      if (!row) {
        row = buildMessage(message);
        els.messageList.appendChild(row);
      } else if (message.role === 'assistant') {
        updateAssistantElement(row, message);
      }
    });
    $$('.message', els.messageList).forEach((row) => {
      if (row.dataset.id && !ids.has(row.dataset.id)) row.remove();
    });
    els.emptyState.hidden = state.messages.length > 0;
    renderTyping();
    if (state.autoScroll) scrollToBottom(false);
    else updateScrollButton();
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(String(value));
    }
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function renderTyping() {
    if (!state.busy) {
      els.typingRow.hidden = true;
      return;
    }
    const lastAssistant = state.messages.filter((message) => message.role === 'assistant').pop();
    const lastUser = state.messages.filter((message) => message.role === 'user').pop();
    // Abaikan jawaban lama: indikator hanya disembunyikan jika asisten baru
    // (setelah pesan user terakhir) sudah punya isi yang terlihat.
    const freshAssistant = !!(
      lastAssistant &&
      (!lastUser || messageCreated(lastAssistant) >= messageCreated(lastUser))
    );
    const hasVisibleAnswer = freshAssistant && (
      lastAssistant.text || lastAssistant.reasoning ||
      (lastAssistant.tools && lastAssistant.tools.length)
    );
    if (hasVisibleAnswer) {
      els.typingRow.hidden = true;
      return;
    }
    els.typingRow.hidden = false;
    const tools = (freshAssistant && lastAssistant.tools) || [];
    const toolRunning = tools.some(
      (tool) => tool.status === 'running' || tool.status === 'pending' || tool.status === 'streaming'
    );
    const withImages = lastUser && (lastUser.images || []).length > 0;
    if (toolRunning) {
      els.typingLabel.textContent = 'Menjalankan tool…';
      els.typingSub.textContent = 'AI memakai tool di folder kerjanya.';
    } else if (freshAssistant && lastAssistant.reasoning) {
      els.typingLabel.textContent = 'Berpikir…';
      els.typingSub.textContent = 'AI sedang menyusun jawaban.';
    } else if (withImages) {
      els.typingLabel.textContent = 'Membaca fotomu…';
      els.typingSub.textContent = 'AI sedang mengamati detail gambar.';
    } else {
      els.typingLabel.textContent = 'Menyiapkan jawaban…';
      els.typingSub.textContent = 'AI sedang memproses pesanmu.';
    }
  }

  // -------------------------------------------------------------------------
  // Scroll
  // -------------------------------------------------------------------------

  function isNearBottom() {
    const el = els.messages;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }

  function scrollToBottom(smooth) {
    const el = els.messages;
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
    els.scrollBottomBtn.hidden = true;
    state.autoScroll = true;
  }

  function updateScrollButton() {
    const show = state.messages.length > 0 && !isNearBottom();
    els.scrollBottomBtn.hidden = !show;
  }

  function autosizeInput() {
    const input = els.promptInput;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 180) + 'px';
  }

  // -------------------------------------------------------------------------
  // Foto di composer
  // -------------------------------------------------------------------------

  function renderImageTray() {
    const loading = state.imageLoading > 0;
    if (!state.images.length && !loading) {
      els.imageTray.hidden = true;
      els.imageTray.innerHTML = '';
      updateVisionUI();
      updateComposer();
      return;
    }
    els.imageTray.hidden = false;
    let html = '';
    state.images.forEach((image) => {
      html +=
        '<div class="tray-item">' +
        '<img src="' + escapeHtml(image.dataUrl) + '" alt="' + escapeHtml(image.name) +
        '" title="' + escapeHtml(image.name + ' · ' + IMG.formatBytes(image.size)) + '">' +
        '<button class="tray-remove" type="button" data-remove="' + escapeHtml(image.id) +
        '" title="Hapus foto" aria-label="Hapus foto">' +
        '<svg class="ic"><use href="#i-close"/></svg></button>' +
        '<span class="tray-name">' + escapeHtml(image.name) + '</span></div>';
    });
    if (loading) {
      html +=
        '<div class="tray-loading"><span class="spinner"></span>' +
        '<span>Mengolah foto…</span></div>';
    } else if (state.images.length < MAX_IMAGES) {
      html +=
        '<button class="tray-add" type="button" data-action="add-image" ' +
        'title="Tambah foto" aria-label="Tambah foto">' +
        '<svg class="ic"><use href="#i-plus"/></svg></button>';
    }
    els.imageTray.innerHTML = html;
    updateVisionUI();
    updateComposer();
  }

  async function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const slots = Math.max(0, MAX_IMAGES - state.images.length - state.imageLoading);
    if (slots <= 0) {
      showToast('Maksimal ' + MAX_IMAGES + ' foto per pesan.');
      return;
    }
    const accepted = files.slice(0, slots);
    if (files.length > slots) {
      showToast('Hanya ' + slots + ' foto lagi yang bisa ditambahkan.');
    }
    const epoch = state.imageEpoch;

    for (const file of accepted) {
      state.imageLoading += 1;
      renderImageTray();
      try {
        const prepared = await IMG.prepare(file);
        if (state.imageEpoch !== epoch) continue;
        if (state.images.length >= MAX_IMAGES) {
          showToast('Maksimal ' + MAX_IMAGES + ' foto per pesan.');
          break;
        }
        state.images.push(prepared);
        if (state.pendingPhotoPrompt) {
          if (!els.promptInput.value.trim()) {
            els.promptInput.value = state.pendingPhotoPrompt;
            autosizeInput();
          }
          state.pendingPhotoPrompt = '';
        }
      } catch (error) {
        if (state.imageEpoch === epoch) {
          showToast(error && error.message ? error.message : 'Foto gagal diproses.', 'error');
        }
      } finally {
        if (state.imageEpoch === epoch) {
          state.imageLoading = Math.max(0, state.imageLoading - 1);
          renderImageTray();
        }
      }
    }
    if (state.imageEpoch === epoch) {
      updateVisionUI();
      updateComposer();
    }
  }

  function removeImage(id) {
    state.images = state.images.filter((image) => image.id !== id);
    renderImageTray();
  }

  function clearImages() {
    state.imageEpoch = (state.imageEpoch || 0) + 1;
    state.images = [];
    state.imageLoading = 0;
    state.pendingPhotoPrompt = '';
    if (els.imageTray) {
      els.imageTray.hidden = true;
      els.imageTray.innerHTML = '';
    }
    updateVisionUI();
    updateComposer();
  }

  function openLightbox(source, caption) {
    if (!source) return;
    els.lightboxImg.src = source;
    els.lightboxImg.alt = caption || 'Foto';
    els.lightboxCaption.textContent = caption || '';
    els.lightbox.hidden = false;
  }

  function closeLightbox() {
    els.lightbox.hidden = true;
    els.lightboxImg.removeAttribute('src');
    els.lightboxCaption.textContent = '';
  }

  // -------------------------------------------------------------------------
  // Composer
  // -------------------------------------------------------------------------

  function updateComposer() {
    const hasText = els.promptInput.value.trim().length > 0;
    const hasImages = state.images.length > 0;
    const blocked = state.busy || state.sending || state.syncing;
    const loading = state.imageLoading > 0;

    els.sendBtn.hidden = state.busy;
    els.stopBtn.hidden = !state.busy;
    els.sendBtn.disabled = blocked || loading || (!hasText && !hasImages);
    els.attachBtn.disabled = blocked || loading || state.images.length >= MAX_IMAGES;
    els.cameraBtn.disabled = blocked || loading || state.images.length >= MAX_IMAGES;
    els.modelSelect.disabled = blocked || !state.bootOk || !state.models.length;

    if (state.busy) {
      els.composerHint.textContent = 'AI sedang menjawab · tekan ■ untuk berhenti';
    } else if (state.images.length >= MAX_IMAGES) {
      els.composerHint.textContent = 'Maksimal ' + MAX_IMAGES + ' foto per pesan';
    } else if (state.sending) {
      els.composerHint.textContent = 'Mengirim pesan…';
    } else {
      els.composerHint.textContent = 'Enter kirim · Shift+Enter baris baru';
    }
    updateVisionUI();
  }

  function restoreComposer(text, images) {
    if (text && !els.promptInput.value.trim()) els.promptInput.value = text;
    if (images && images.length) state.images = images.slice();
    autosizeInput();
    renderImageTray();
    updateComposer();
  }

  async function createSession() {
    if (!state.selectedModel) throw new ApiError('Pilih model terlebih dahulu.', 400);
    const data = await api('POST', '/api/sessions', {
      model: {
        providerID: state.selectedModel.providerID,
        id: state.selectedModel.id,
      },
      agent: 'build',
    }, 90000);
    if (!data.session || !data.session.id) {
      throw new ApiError('OpenCode tidak mengembalikan sesi baru.', 502);
    }
    state.sessionId = data.session.id;
    state.session = data.session;
    updateHash(state.sessionId);
    saveLastSession(state.sessionId);
    updateHeader();
    renderSessions();
    return data.session;
  }

  async function sendMessage() {
    if (state.busy || state.sending || state.syncing) return;
    const text = els.promptInput.value.trim();
    const images = state.images.slice();
    if (!text && !images.length) return;
    if (text.length > 50000) {
      showToast('Pesan terlalu panjang (maks 50.000 karakter).', 'error');
      return;
    }
    if (images.length && !isVision(state.selectedModel)) {
      showToast('Model ini belum bisa melihat foto. Pilih model dengan label "Bisa foto" dulu.', 'error');
      els.modelSelect.focus();
      return;
    }
    if (!state.selectedModel) {
      showToast('Model belum siap. Tunggu sebentar lalu coba lagi.', 'error');
      return;
    }

    state.sending = true;
    hideBanner();
    updateComposer();
    let createdNew = false;
    let attemptSid = '';

    try {
      if (!state.sessionId) {
        await createSession();
        createdNew = true;
      }
      const sid = state.sessionId;
      attemptSid = sid;
      const now = Date.now();
      const optimistic = {
        id: 'local-' + now,
        role: 'user',
        text: text,
        images: images.map((image) => ({ url: image.dataUrl, name: image.name })),
        created: now,
        completed: true,
        local: true,
      };
      state.messages.push(optimistic);
      sortMessages();
      els.promptInput.value = '';
      autosizeInput();
      state.images = [];
      state.imageEpoch = (state.imageEpoch || 0) + 1;
      renderImageTray();
      state.busy = true;
      state.settleTries = 0;
      state.pollErrors = 0;
      updateHeader();
      updateComposer();
      renderMessages({ scroll: true });
      renderTyping();
      startPolling(220);

      await api('POST', '/api/sessions/' + encodeURIComponent(sid) + '/messages', {
        text: text,
        images: images.map((image) => ({ name: image.name, dataUrl: image.dataUrl })),
      }, 180000);

      if (state.sessionId !== sid) return;
      state.sending = false;
      updateHeader();
      updateComposer();
      startPolling(180);
      refreshSessions();
    } catch (error) {
      // Jangan sentuh tampilan jika pengguna sudah pindah percakapan.
      if (attemptSid && state.sessionId !== attemptSid) return;
      if (state.sessionId) {
        state.messages = state.messages.filter((message) => !message.local);
      }
      state.busy = false;
      state.sending = false;
      updateHeader();
      updateComposer();
      renderMessages();
      restoreComposer(text, images);
      renderTyping();
      showToast(friendlyError(error), 'error');
      if (state.sessionId) startPolling(700);
      if (error instanceof ApiError && error.status === 409) {
        loadSession(state.sessionId, { keepScroll: true });
      } else if (createdNew) {
        refreshSessions();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Polling jawaban
  // -------------------------------------------------------------------------

  function startPolling(delay) {
    if (!state.sessionId) return;
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(pollOnce, delay || POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = 0;
    }
  }

  async function pollOnce() {
    state.pollTimer = 0;
    if (!state.sessionId) return;
    if (state.syncing) {
      startPolling(400);
      return;
    }
    if (state.pollInFlight) {
      startPolling(400);
      return;
    }
    state.pollInFlight = true;
    const sid = state.sessionId;

    try {
      const data = await api(
        'GET',
        '/api/sessions/' + encodeURIComponent(sid) + '/poll',
        undefined,
        60000
      );
      if (sid !== state.sessionId) return;

      state.pollErrors = 0;
      if (data.session) updateSessionSummary(data.session);
      state.session = data.session || state.session;

      const users = state.messages.filter((message) => message.role === 'user');
      state.messages = users.concat(visibleMessages(data.messages || []));
      sortMessages();
      // Selama POST kirim belum selesai, jangan anggap jawaban selesai.
      state.busy = !!data.busy || state.sending;
      state.pendingPermissions = usablePermissions(data.permissions);
      const key = state.pendingPermissions.map((permission) => permission.id).join(',');
      if (key !== state.permissionKey) state.permissionKey = key;

      updateHeader();
      updateComposer();
      syncMessageDom();
      maybeShowPermission();

      if (state.busy) {
        state.settleTries = 0;
        startPolling(POLL_MS);
      } else if (state.sending) {
        // Pesan masih dalam perjalanan ke OpenCode; jangan anggap selesai.
        startPolling(350);
      } else {
        const assistants = (data.messages || []).filter((message) => message.role === 'assistant');
        const last = assistants[assistants.length - 1];
        if (last && !last.completed && state.settleTries < 4) {
          state.settleTries += 1;
          startPolling(500);
        } else {
          state.settleTries = 0;
          finishRun(sid);
        }
      }
    } catch (error) {
      if (sid !== state.sessionId) return;
      state.pollErrors += 1;
      if (state.pollErrors <= 2) {
        startPolling(1100 * state.pollErrors);
      } else {
        state.busy = false;
        state.sending = false;
        updateHeader();
        updateComposer();
        renderTyping();
        showBanner(
          'Koneksi ke AI terputus. ' + friendlyError(error),
          'Muat ulang',
          () => loadSession(sid, { keepScroll: true })
        );
      }
    } finally {
      state.pollInFlight = false;
    }
  }

  async function finishRun(sid) {
    if (state.sending) return;
    state.busy = false;
    state.sending = false;
    state.syncing = true;
    updateHeader();
    updateComposer();
    renderTyping();
    try {
      try {
        const data = await api(
          'GET',
          '/api/sessions/' + encodeURIComponent(sid),
          undefined,
          60000
        );
        if (sid !== state.sessionId) return;
        const wasNear = isNearBottom();
        applyChat(data, { forceScroll: wasNear });
      } catch (error) {
        // Data hasil polling tetap tampil; cukup segarkan daftar sesi.
      }
      if (sid !== state.sessionId) return;
      await refreshSessions();
      if (sid !== state.sessionId) return;
      if (state.pendingPermissions.length) maybeShowPermission();
    } finally {
      state.syncing = false;
      if (sid === state.sessionId) {
        updateHeader();
        updateComposer();
      }
    }
  }

  async function stopGeneration() {
    if (!state.sessionId || !state.busy) return;
    if (state.sending) {
      showToast('Tunggu pesan selesai dikirim.');
      return;
    }
    els.stopBtn.disabled = true;
    try {
      await api(
        'POST',
        '/api/sessions/' + encodeURIComponent(state.sessionId) + '/interrupt',
        {},
        30000
      );
      showToast('Permintaan berhenti dikirim…');
      startPolling(350);
    } catch (error) {
      showToast(friendlyError(error), 'error');
    } finally {
      els.stopBtn.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // Izin tool
  // -------------------------------------------------------------------------

  function usablePermissions(list) {
    return (list || []).filter(
      (permission) => permission && permission.id && !state.answeredPermissions.has(permission.id)
    );
  }

  function permissionKey(list) {
    return (list || []).map((permission) => permission.id).join(',');
  }

  function maybeShowPermission() {
    if (!state.pendingPermissions.length) return;
    if (state.modalOpen) return;
    state.permissionKey = permissionKey(state.pendingPermissions);
    showPermissionModal(state.pendingPermissions);
  }

  async function replyPermission(requestId, decision) {
    if (!state.sessionId) return;
    try {
      await api(
        'POST',
        '/api/sessions/' + encodeURIComponent(state.sessionId) +
          '/permissions/' + encodeURIComponent(requestId),
        { decision: decision },
        30000
      );
      closeModal({ skipPermission: true });
      state.answeredPermissions.add(requestId);
      state.pendingPermissions = state.pendingPermissions.filter(
        (permission) => permission.id !== requestId
      );
      state.permissionKey = '';
      showToast(
        decision === 'reject' ? 'Izin ditolak.' : 'Izin diberikan. AI melanjutkan…'
      );
      startPolling(250);
    } catch (error) {
      state.permissionKey = '';
      $$('[data-perm]', els.modalCard).forEach((button) => { button.disabled = false; });
      showToast(friendlyError(error), 'error');
    }
  }

  // -------------------------------------------------------------------------
  // Modal
  // -------------------------------------------------------------------------

  function openModal(html, options) {
    const opts = options || {};
    els.modalCard.className = 'modal' + (opts.wide ? ' wide' : '');
    els.modalCard.innerHTML = html;
    els.modalBackdrop.hidden = false;
    state.modalOpen = true;
    state.modalDismissible = opts.dismissible !== false;
    requestAnimationFrame(() => {
      const target = opts.focus
        ? $(opts.focus, els.modalCard)
        : (els.modalCard.querySelector('input, .btn-primary') ||
          els.modalCard.querySelector('button'));
      if (target) {
        try {
          target.focus();
        } catch (error) { /* abaikan */ }
      }
    });
  }

  function closeModal(options) {
    const opts = options || {};
    els.modalBackdrop.hidden = true;
    els.modalCard.innerHTML = '';
    els.modalCard.className = 'modal';
    state.modalOpen = false;
    state.modalDismissible = true;
    if (!opts.skipPermission) {
      setTimeout(() => maybeShowPermission(), 80);
    }
  }

  function modalHeader(icon, title, sub, tone) {
    return (
      '<div class="modal-top">' +
      '<span class="modal-icon' + (tone === 'danger' ? ' danger' : '') + '">' +
      '<svg class="ic"><use href="#' + escapeHtml(icon) + '"/></svg></span>' +
      '<div class="modal-title-wrap"><h3 id="modalTitle">' + escapeHtml(title) + '</h3>' +
      '<p class="modal-sub">' + escapeHtml(sub) + '</p></div>' +
      '<button class="icon-btn modal-close" type="button" data-close aria-label="Tutup">' +
      '<svg class="ic"><use href="#i-close"/></svg></button></div>'
    );
  }

  function showRenameModal() {
    if (!state.sessionId) return;
    const current = sessionTitle(state.session);
    const value = current === 'Percakapan baru' ? '' : current;
    openModal(
      modalHeader(
        'i-pencil',
        'Ganti judul',
        'Beri nama percakapan ini agar mudah ditemukan di riwayat.'
      ) +
      '<form id="renameForm" novalidate>' +
      '<div class="modal-field"><label for="renameInput">Judul percakapan</label>' +
      '<input id="renameInput" class="modal-input" type="text" maxlength="120" ' +
      'autocomplete="off" placeholder="Contoh: Analisis foto produk" value="' +
      escapeHtml(value) + '"></div>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-ghost" type="button" data-close>Batal</button>' +
      '<button class="btn btn-primary" type="submit">Simpan</button>' +
      '</div></form>',
      { focus: '#renameInput' }
    );

    const form = $('#renameForm', els.modalCard);
    const input = $('#renameInput', els.modalCard);
    const submit = form.querySelector('button[type="submit"]');
    if (input) {
      input.focus();
      input.select();
    }
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const title = input.value.replace(/\s+/g, ' ').trim();
      if (!title) {
        showToast('Judul tidak boleh kosong.', 'error');
        input.focus();
        return;
      }
      const sessionId = state.sessionId;
      submit.disabled = true;
      try {
        await api(
          'PATCH',
          '/api/sessions/' + encodeURIComponent(sessionId),
          { title: title }
        );
        if (state.sessionId === sessionId) {
          if (state.session) {
            state.session.title = title;
            updateSessionSummary(state.session);
          }
          updateHeader();
          // Jangan tutup modal lain yang mungkin sudah terbuka.
          if (els.modalCard.contains(form)) closeModal();
        }
        await refreshSessions();
        showToast('Judul diperbarui.');
      } catch (error) {
        showToast(friendlyError(error), 'error');
      } finally {
        submit.disabled = false;
      }
    });
  }

  function showDeleteModal() {
    if (!state.sessionId) return;
    if (state.sending || state.syncing) {
      showToast('Tunggu pesan selesai diproses.');
      return;
    }
    if (state.busy) {
      showToast('Hentikan jawaban AI dulu sebelum menghapus percakapan.');
      return;
    }
    openModal(
      modalHeader(
        'i-trash',
        'Hapus percakapan?',
        'Riwayat dan foto pada percakapan ini akan dihapus dari OpenCode.',
        'danger'
      ) +
      '<div class="modal-body"><p>Percakapan <strong>' +
      escapeHtml(sessionTitle(state.session)) +
      '</strong> akan dihapus permanen. Tindakan ini tidak bisa dibatalkan.</p></div>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-ghost" type="button" data-close>Batal</button>' +
      '<button class="btn btn-danger" type="button" id="confirmDeleteBtn">' +
      '<svg class="ic"><use href="#i-trash"/></svg>Hapus percakapan</button>' +
      '</div>'
    );

    const button = $('#confirmDeleteBtn', els.modalCard);
    button.addEventListener('click', async () => {
      const sessionId = state.sessionId;
      button.disabled = true;
      try {
        await api(
          'DELETE',
          '/api/sessions/' + encodeURIComponent(sessionId),
          undefined,
          45000
        );
        if (els.modalCard.contains(button)) closeModal({ skipPermission: true });
        if (state.sessionId === sessionId) resetChat({ noFocus: true });
        await refreshSessions();
        showToast('Percakapan dihapus.');
      } catch (error) {
        button.disabled = false;
        showToast(friendlyError(error), 'error');
      }
    });
  }

  function infoRow(label, value, strong) {
    return (
      '<div class="about-row"><span>' + escapeHtml(label) + '</span><span>' +
      (strong ? '<b>' + escapeHtml(value) + '</b>' : escapeHtml(value)) +
      '</span></div>'
    );
  }

  function openCodeVersion() {
    const info = state.boot && state.boot.opencode;
    return info && info.version ? String(info.version) : '';
  }

  function showAboutModal() {
    const app = (state.boot && state.boot.app) || {};
    const version = app.version || '1.0.0';
    const photos = state.models.filter((model) => model.vision).length;
    openModal(
      modalHeader(
        'i-spark',
        'Tentang Lensa',
        'Chat AI dengan foto, ditenagai OpenCode.'
      ) +
      '<div class="modal-body">' +
      '<p><strong>Lensa</strong> adalah antarmuka web ringan untuk OpenCode. ' +
      'Unggah atau tempel foto, lalu minta AI menjelaskan, membacakan teks, ' +
      'atau membuat caption dari gambar tersebut.</p>' +
      '<div class="about-grid">' +
      infoRow('Versi Lensa', 'v' + version, true) +
      infoRow('OpenCode', openCodeVersion() ? 'v' + openCodeVersion() : '—') +
      infoRow('Model tersedia', state.models.length + ' model') +
      infoRow('Model bisa foto', photos + ' model') +
      infoRow('Folder kerja', (state.boot && state.boot.workspace) || '—') +
      '</div>' +
      '<div class="modal-note">Server OpenCode berjalan privat di perangkat ini. ' +
      'Pesan dan foto diteruskan ke penyedia model yang kamu pilih melalui OpenCode. ' +
      'Jangan mengirim data yang sangat sensitif.</div>' +
      '<div class="about-links">' +
      '<a href="https://opencode.ai" target="_blank" rel="noopener noreferrer">' +
      '<svg class="ic"><use href="#i-external"/></svg>opencode.ai</a>' +
      '<a href="https://opencode.ai/docs" target="_blank" rel="noopener noreferrer">' +
      '<svg class="ic"><use href="#i-external"/></svg>Dokumentasi</a>' +
      '</div></div>' +
      '<div class="modal-actions"><button class="btn btn-ghost" type="button" data-close>' +
      'Tutup</button></div>'
    );
  }

  function showStatusModal() {
    const ready = !!(state.boot && state.boot.ok);
    const photos = state.models.filter((model) => model.vision).length;
    openModal(
      modalHeader(
        'i-shield',
        'Status OpenCode',
        ready ? 'Terhubung dan siap menerima pesan.' : 'Belum terhubung ke OpenCode.'
      ) +
      '<div class="modal-body">' +
      '<div class="about-grid">' +
      infoRow('Status', ready ? 'Siap' : 'Tidak terjangkau', true) +
      infoRow('OpenCode', openCodeVersion() ? 'v' + openCodeVersion() : '—') +
      infoRow('Model', state.models.length + ' tersedia · ' + photos + ' bisa foto') +
      infoRow('Model aktif', state.selectedModel ? state.selectedModel.name : '—') +
      infoRow('Folder kerja', (state.boot && state.boot.workspace) || '—') +
      '</div>' +
      '<div class="modal-note">OpenCode dijalankan sebagai proses privat di ' +
      '127.0.0.1. Halaman ini tidak menampilkan kata sandi server.</div>' +
      '</div>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-ghost" type="button" data-close>Tutup</button>' +
      '<button class="btn btn-primary" type="button" id="statusReloadBtn">' +
      '<svg class="ic"><use href="#i-refresh"/></svg>Muat ulang data</button>' +
      '</div>'
    );
    const reload = $('#statusReloadBtn', els.modalCard);
    reload.addEventListener('click', () => {
      closeModal({ skipPermission: true });
      loadBootstrap({ keepCurrent: !!state.sessionId });
    });
  }

  function showPermissionModal(requests) {
    const list = usablePermissions(requests);
    const request = list[0];
    if (!request) return;
    const resources = (request.resources || []).filter(Boolean);
    const extra = list.length > 1
      ? ' Masih ada ' + (list.length - 1) + ' permintaan lain setelah ini.'
      : '';
    openModal(
      modalHeader(
        'i-shield',
        'Izin diperlukan',
        'OpenCode ingin memakai tool untuk melanjutkan jawaban.'
      ) +
      '<div class="modal-body">' +
      '<p>AI meminta izin menjalankan <strong>' +
      escapeHtml(request.action || 'tool') + '</strong> di folder kerja Lensa.' + extra + '</p>' +
      resources.map((resource) =>
        '<code class="perm-resource">' + escapeHtml(resource) + '</code>'
      ).join('') +
      (request.message
        ? '<p style="margin-top:10px">' + escapeHtml(request.message) + '</p>'
        : '') +
      '<div class="modal-note">Pilih <strong>Izinkan sekali</strong> untuk aksi ini, ' +
      '<strong>Selalu izinkan</strong> untuk aksi serupa, atau <strong>Tolak</strong> ' +
      'agar AI mencari cara lain.</div>' +
      '</div>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-ghost" type="button" data-perm="reject">Tolak</button>' +
      '<button class="btn btn-ghost" type="button" data-perm="always">Selalu izinkan</button>' +
      '<button class="btn btn-primary" type="button" data-perm="once">Izinkan sekali</button>' +
      '</div>',
      { dismissible: false, wide: true }
    );

    // Modal izin tidak boleh ditutup lewat tombol X; harus memilih keputusan.
    const closeButton = $('.modal-close', els.modalCard);
    if (closeButton) closeButton.remove();

    $$('[data-perm]', els.modalCard).forEach((button) => {
      button.addEventListener('click', async () => {
        const decision = button.dataset.perm;
        $$('[data-perm]', els.modalCard).forEach((item) => { item.disabled = true; });
        await replyPermission(request.id, decision);
      });
    });
  }

  // -------------------------------------------------------------------------
  // Sidebar, file picker, drag & drop
  // -------------------------------------------------------------------------

  function openSidebar() {
    els.app.classList.add('sidebar-open');
    els.menuBtn.setAttribute('aria-expanded', 'true');
  }

  function closeSidebar() {
    els.app.classList.remove('sidebar-open');
    els.menuBtn.setAttribute('aria-expanded', 'false');
  }

  function openFilePicker(input) {
    if (!input || state.busy || state.sending || state.syncing) return;
    input.value = '';
    input.click();
  }

  function hasDragFiles(event) {
    return !!(
      event.dataTransfer &&
      Array.from(event.dataTransfer.types || []).includes('Files')
    );
  }

  async function copyCodeText(text) {
    function fallbackCopy() {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        showToast('Kode disalin.');
      } catch (error) {
        showToast('Gagal menyalin kode.', 'error');
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        showToast('Kode disalin.');
        return;
      } catch (error) {
        fallbackCopy();
        return;
      }
    }
    fallbackCopy();
  }

  function bindDragAndDrop() {
    window.addEventListener('dragenter', (event) => {
      if (!hasDragFiles(event) || state.busy || state.sending) return;
      event.preventDefault();
      state.dragDepth += 1;
      els.composerShell.classList.add('dragging');
    });
    window.addEventListener('dragover', (event) => {
      if (!hasDragFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (event) => {
      if (!hasDragFiles(event)) return;
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (!state.dragDepth) els.composerShell.classList.remove('dragging');
    });
    window.addEventListener('drop', (event) => {
      if (!hasDragFiles(event)) return;
      event.preventDefault();
      state.dragDepth = 0;
      els.composerShell.classList.remove('dragging');
      if (state.busy || state.sending) {
        showToast('Tunggu jawaban selesai sebelum menambah foto.');
        return;
      }
      if (event.dataTransfer && event.dataTransfer.files.length) {
        addFiles(event.dataTransfer.files);
      }
    });
    window.addEventListener('dragend', () => {
      state.dragDepth = 0;
      els.composerShell.classList.remove('dragging');
    });
  }

  // -------------------------------------------------------------------------
  // Event
  // -------------------------------------------------------------------------

  function bindEvents() {
    els.newChatBtn.addEventListener('click', newChat);
    els.brandHome.addEventListener('click', (event) => {
      event.preventDefault();
      newChat();
    });
    els.refreshChatsBtn.addEventListener('click', async () => {
      els.refreshChatsBtn.disabled = true;
      const sessions = await refreshSessions(true);
      if (sessions) showToast('Riwayat diperbarui.');
      els.refreshChatsBtn.disabled = false;
    });

    els.chatList.addEventListener('click', (event) => {
      const button = event.target.closest('[data-session]');
      if (!button) return;
      if (state.sending) {
        showToast('Tunggu pesan selesai dikirim.');
        return;
      }
      const id = button.dataset.session;
      closeSidebar();
      if (id === state.sessionId) return;
      loadSession(id);
    });

    els.renameBtn.addEventListener('click', showRenameModal);
    els.chatTitle.addEventListener('click', () => {
      if (state.sessionId) showRenameModal();
    });
    els.chatTitle.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (state.sessionId) showRenameModal();
      }
    });
    els.deleteChatBtn.addEventListener('click', showDeleteModal);

    els.modelSelect.addEventListener('change', () => {
      const model = findModelByValue(els.modelSelect.value);
      if (!model) {
        renderModels();
        return;
      }
      changeModel(model);
    });

    els.sendBtn.addEventListener('click', sendMessage);
    els.stopBtn.addEventListener('click', stopGeneration);
    els.attachBtn.addEventListener('click', () => openFilePicker(els.fileInput));
    els.cameraBtn.addEventListener('click', () => openFilePicker(els.cameraInput));

    els.fileInput.addEventListener('change', (event) => {
      const files = event.target.files;
      if (files && files.length) addFiles(files);
      else state.pendingPhotoPrompt = '';
      event.target.value = '';
    });
    els.cameraInput.addEventListener('change', (event) => {
      const files = event.target.files;
      if (files && files.length) addFiles(files);
      else state.pendingPhotoPrompt = '';
      event.target.value = '';
    });

    els.imageTray.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-remove]');
      if (remove) {
        removeImage(remove.dataset.remove);
        return;
      }
      const add = event.target.closest('[data-action="add-image"]');
      if (add) {
        openFilePicker(els.fileInput);
        return;
      }
      const image = event.target.closest('.tray-item img');
      if (image) openLightbox(image.src, image.alt);
    });

    els.promptInput.addEventListener('input', () => {
      if (state.pendingPhotoPrompt && els.promptInput.value) {
        state.pendingPhotoPrompt = '';
      }
      autosizeInput();
      updateComposer();
    });
    els.promptInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        if (state.busy || state.sending) return;
        event.preventDefault();
        sendMessage();
      }
    });

    els.scrollBottomBtn.addEventListener('click', () => scrollToBottom(true));
    els.messages.addEventListener('scroll', () => {
      state.autoScroll = isNearBottom();
      updateScrollButton();
    }, { passive: true });

    els.menuBtn.addEventListener('click', openSidebar);
    els.sidebarCloseBtn.addEventListener('click', closeSidebar);
    els.sidebarScrim.addEventListener('click', closeSidebar);

    els.statusBtn.addEventListener('click', showStatusModal);
    els.aboutBtn.addEventListener('click', showAboutModal);
    els.bannerAction.addEventListener('click', () => {
      if (state.bannerAction) state.bannerAction();
    });

    els.lightboxCloseBtn.addEventListener('click', closeLightbox);
    els.lightbox.addEventListener('click', (event) => {
      if (event.target === els.lightbox) closeLightbox();
    });

    els.modalBackdrop.addEventListener('click', (event) => {
      if (event.target === els.modalBackdrop && state.modalDismissible) closeModal();
    });
    els.modalCard.addEventListener('click', (event) => {
      const closer = event.target.closest('[data-close]');
      if (closer) closeModal();
    });

    els.messageList.addEventListener('click', (event) => {
      const image = event.target.closest('.msg-image');
      if (image) {
        openLightbox(image.dataset.full, image.dataset.name);
        return;
      }
      const copy = event.target.closest('.copy-code');
      if (copy) {
        const block = copy.closest('.code-block');
        const code = block && block.querySelector('code');
        if (code) copyCodeText(code.textContent || '');
      }
    });

    els.suggestions.addEventListener('click', (event) => {
      const photo = event.target.closest('[data-photo-prompt]');
      if (photo) {
        state.pendingPhotoPrompt = photo.dataset.photoPrompt || '';
        if (state.images.length) {
          if (!els.promptInput.value.trim()) {
            els.promptInput.value = state.pendingPhotoPrompt;
            state.pendingPhotoPrompt = '';
            autosizeInput();
            updateComposer();
          }
          els.promptInput.focus();
        } else {
          openFilePicker(els.fileInput);
        }
        return;
      }
      const text = event.target.closest('[data-text-prompt]');
      if (text) {
        els.promptInput.value = text.dataset.textPrompt || '';
        autosizeInput();
        updateComposer();
        els.promptInput.focus();
      }
    });

    els.visionHint.addEventListener('click', (event) => {
      if (event.target.closest('[data-action="pick-vision"]')) {
        chooseFirstVisionModel();
      }
    });

    document.addEventListener('paste', (event) => {
      if (state.busy || state.sending) return;
      const items = event.clipboardData && event.clipboardData.items;
      if (!items) return;
      const files = [];
      Array.from(items).forEach((item) => {
        if (item.kind === 'file' && String(item.type || '').startsWith('image/')) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      });
      if (files.length) {
        event.preventDefault();
        addFiles(files);
      }
    });

    document.addEventListener('keydown', (event) => {
      const modifier = event.ctrlKey || event.metaKey;
      if (modifier && String(event.key).toLowerCase() === 'k') {
        event.preventDefault();
        newChat();
        return;
      }
      if (event.key === 'Escape') {
        if (!els.lightbox.hidden) {
          closeLightbox();
          return;
        }
        if (state.modalOpen) {
          if (state.modalDismissible) closeModal();
          return;
        }
        closeSidebar();
      }
    });

    window.addEventListener('hashchange', () => {
      const id = sessionIdFromHash();
      if (id) {
        if (id !== state.sessionId) {
          if (state.sending) return;
          closeSidebar();
          loadSession(id);
        }
      } else if (state.sessionId) {
        resetChat({ keepHash: true });
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !state.busy && !state.sending) {
        refreshSessions(false);
      }
    });

    bindDragAndDrop();
  }

  // -------------------------------------------------------------------------
  // Bootstrap + init
  // -------------------------------------------------------------------------

  async function loadBootstrap(options) {
    const opts = options || {};
    hideBanner();
    setStatus('loading', 'Menghubungkan…', 'Menunggu OpenCode siap');
    els.modelSelect.disabled = true;

    try {
      const data = await api('GET', '/api/bootstrap', undefined, 180000);
      state.boot = data;
      state.bootOk = true;
      state.models = Array.isArray(data.models) ? data.models : [];
      state.sessions = Array.isArray(data.sessions) ? data.sessions : [];

      let model = null;
      if (opts.keepCurrent && state.selectedModel) model = findModel(state.selectedModel);
      if (!model && state.session && state.session.model) {
        model = findModel(state.session.model);
      }
      if (!model) model = findModel(savedModel());
      if (!model) model = findModel(data.defaultModel);
      if (!model) model = state.models.find((item) => item.vision) || state.models[0] || null;
      if (model) {
        setSelectedModel(model, { persist: false });
      } else {
        state.selectedModel = null;
      }
      renderModels();
      renderSessions();

      const version = openCodeVersion();
      setStatus(
        'online',
        'OpenCode siap',
        (version ? 'v' + version + ' · ' : '') + state.models.length + ' model'
      );

      if (!opts.keepCurrent) {
        const hashId = sessionIdFromHash();
        const last = lastSession();
        let candidate = hashId;
        if (!candidate && last && state.sessions.some((item) => item.id === last)) {
          candidate = last;
        }
        if (candidate && state.sessions.some((item) => item.id === candidate)) {
          await loadSession(candidate);
        } else {
          resetChat({ noFocus: true });
        }
      } else {
        updateHeader();
        updateComposer();
      }
      if (state.pendingPermissions.length) maybeShowPermission();
      return true;
    } catch (error) {
      state.boot = null;
      state.bootOk = false;
      setStatus('offline', 'OpenCode tidak terjangkau', friendlyError(error));
      els.modelSelect.innerHTML = '<option value="">Tidak bisa memuat model</option>';
      els.modelSelect.disabled = true;
      updateComposer();
      showBanner(
        'Tidak bisa memuat model dari OpenCode. ' + friendlyError(error),
        'Coba lagi',
        () => loadBootstrap(opts)
      );
      return false;
    }
  }

  function init() {
    if (!MD || !IMG) {
      els.bannerAction.addEventListener('click', () => window.location.reload());
      showBanner('Ada aset halaman yang gagal dimuat. Muat ulang halaman.', 'Muat ulang', () => {
        window.location.reload();
      });
      return;
    }
    bindEvents();
    closeSidebar();
    autosizeInput();
    updateVisionUI();
    updateComposer();
    loadBootstrap();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
