'use strict';
/* JNS : application web (une seule page). Messages texte uniquement. */
(function () {
  const app = document.getElementById('app');

  /* ---------- Petits outils ---------- */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === false || v == null) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, v);
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const ICONS = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    send: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
    group: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>'
  };
  function icon(name, size = 22) {
    const span = document.createElement('span');
    span.style.display = 'inline-flex';
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML =
      `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
    return span;
  }

  const PALETTE = [
    ['#cfe8fa', '#1d3461'],
    ['#ffe3d0', '#7a3300'],
    ['#e6ddf5', '#4b2a80'],
    ['#d8f0dc', '#1e5b2d'],
    ['#fde2e8', '#8a1f3d']
  ];
  function avatar(initials, seed, opts = {}) {
    const [bg, fg] = PALETTE[Math.abs(seed) % PALETTE.length];
    const cls = ['avatar', opts.group ? 'group' : '', opts.size || ''].filter(Boolean).join(' ');
    return h('div', { class: cls, style: `background:${bg};color:${fg}`, 'aria-hidden': 'true' }, initials);
  }

  const fmtTime = (ts) => new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }
  function dayDiff(ts) {
    const a = new Date(ts);
    const b = new Date();
    a.setHours(0, 0, 0, 0);
    b.setHours(0, 0, 0, 0);
    return Math.round((b - a) / 86400000);
  }
  function listTime(ts) {
    const n = dayDiff(ts);
    if (n <= 0) return fmtTime(ts);
    if (n === 1) return 'Hier';
    if (n < 7) return new Date(ts).toLocaleDateString('fr-FR', { weekday: 'long' });
    return new Date(ts).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' });
  }
  function dayLabel(ts) {
    const n = dayDiff(ts);
    if (n <= 0) return "Aujourd'hui";
    if (n === 1) return 'Hier';
    return new Date(ts).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  }

  /* ---------- Session ---------- */
  let token = null;
  let me = null;
  try {
    token = localStorage.getItem('jns_token');
  } catch {}
  function saveToken(t) {
    token = t;
    try {
      if (t) localStorage.setItem('jns_token', t);
      else localStorage.removeItem('jns_token');
    } catch {}
  }

  async function api(method, url, body) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch {
      throw new Error('Pas de connexion. Vérifie ton internet.');
    }
    let data = {};
    try {
      data = await res.json();
    } catch {}
    if (res.status === 401 && token && !/\/api\/(login|signup)$/.test(url)) {
      logout();
      throw new Error('Session expirée. Reconnecte-toi.');
    }
    if (!res.ok) throw new Error(data.error || 'Une erreur est survenue.');
    return data;
  }

  function logout() {
    saveToken(null);
    me = null;
    convs = [];
    closeSocket();
    go('/login');
  }

  /* ---------- Temps réel ---------- */
  let ws = null;
  let wsTimer = null;
  let wsTries = 0;
  let wsWanted = false;
  function openSocket() {
    wsWanted = true;
    if (ws || !token) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token }));
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.type === 'ready') {
        wsTries = 0;
        onReconnect();
      } else if (m.type === 'message') onIncoming(m.message);
      else if (m.type === 'conversation') refreshList();
    };
    ws.onclose = () => {
      ws = null;
      if (!wsWanted || !token) return;
      wsTries += 1;
      clearTimeout(wsTimer);
      wsTimer = setTimeout(openSocket, Math.min(30000, 1000 * 2 ** Math.min(wsTries, 5)));
    };
    ws.onerror = () => {};
  }
  function closeSocket() {
    wsWanted = false;
    clearTimeout(wsTimer);
    if (ws) {
      const s = ws;
      ws = null;
      s.close();
    }
  }

  /* ---------- Données partagées ---------- */
  let convs = [];
  let listRender = null; // fonction qui redessine la liste, si elle est affichée
  let chat = null; // état du chat ouvert

  async function loadConvs() {
    const d = await api('GET', '/api/conversations');
    convs = d.conversations;
    if (listRender) listRender();
  }
  let refreshTimer = null;
  function refreshList() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => loadConvs().catch(() => {}), 150);
  }
  function onReconnect() {
    refreshList();
    if (chat) chat.reload();
  }
  function onIncoming(msg) {
    if (chat && chat.id === msg.conversationId) {
      chat.add(msg);
      if (msg.senderId !== me.id) api('POST', `/api/conversations/${msg.conversationId}/read`).catch(() => {});
    }
    refreshList();
  }

  /* ---------- Navigation ---------- */
  function go(path) {
    if (location.hash === '#' + path) route();
    else location.hash = path;
  }
  function parseRoute() {
    const p = (location.hash.slice(1) || '/').split('?')[0];
    return p;
  }
  function mount(node) {
    app.replaceChildren(node);
  }

  async function route() {
    listRender = null;
    chat = null;
    const p = parseRoute();
    const isAuth = p === '/login' || p === '/signup';

    if (!token) {
      if (p === '/signup') return viewSignup();
      if (p !== '/login') return go('/login');
      return viewLogin();
    }
    if (!me) {
      try {
        me = (await api('GET', '/api/me')).user;
      } catch {
        return;
      }
    }
    openSocket();
    if (isAuth) return go('/');

    let m;
    if (p === '/') return viewList('all');
    if (p === '/groups') return viewList('group');
    if (p === '/new') return viewPick('private');
    if (p === '/newgroup') return viewPick('group');
    if (p === '/profile') return viewProfile();
    if ((m = /^\/c\/(\d+)$/.exec(p))) return viewChat(Number(m[1]));
    return go('/');
  }
  window.addEventListener('hashchange', route);

  /* ---------- Écrans de connexion / inscription ---------- */
  function field(id, label, attrs) {
    return h('div', { class: 'field' }, h('label', { for: id }, label), h('input', { id, name: id, ...attrs }));
  }

  function viewSignup() {
    const err = h('p', { class: 'error', role: 'alert' });
    const btn = h('button', { class: 'btn', type: 'submit' }, 'Créer mon compte');
    const form = h(
      'form',
      {
        class: 'form',
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          btn.disabled = true;
          try {
            const v = (id) => form.elements[id].value;
            const d = await api('POST', '/api/signup', {
              nom: v('nom'),
              prenom: v('prenom'),
              telephone: v('telephone'),
              age: Number(v('age')),
              motdepasse: v('motdepasse')
            });
            saveToken(d.token);
            me = d.user;
            go('/');
          } catch (ex) {
            err.textContent = ex.message;
          } finally {
            btn.disabled = false;
          }
        }
      },
      h(
        'div',
        { class: 'row2' },
        field('nom', 'Nom', { type: 'text', autocomplete: 'family-name', placeholder: 'Joseph', maxlength: 40 }),
        field('prenom', 'Prénom', { type: 'text', autocomplete: 'given-name', placeholder: 'Marie', maxlength: 40 })
      ),
      field('telephone', 'Numéro de téléphone', { type: 'tel', autocomplete: 'tel', placeholder: '+509 0000 0000' }),
      field('age', 'Âge', { type: 'number', inputmode: 'numeric', min: 1, max: 120, placeholder: '25' }),
      field('motdepasse', 'Mot de passe', {
        type: 'password',
        autocomplete: 'new-password',
        placeholder: 'Au moins 6 caractères'
      }),
      err,
      btn
    );
    mount(
      h(
        'main',
        { class: 'screen auth' },
        h('div', { class: 'brand' }, h('img', { src: '/logo.png', alt: '' }), h('span', null, 'JNS')),
        h('h1', null, 'Crée ton compte'),
        h('p', { class: 'lead' }, 'Messages simples, connexion facile.'),
        form,
        h('p', { class: 'alt' }, 'Déjà un compte ? ', h('a', { href: '#/login' }, 'Se connecter'))
      )
    );
  }

  function viewLogin() {
    const err = h('p', { class: 'error', role: 'alert' });
    const btn = h('button', { class: 'btn', type: 'submit' }, 'Se connecter');
    const form = h(
      'form',
      {
        class: 'form',
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          btn.disabled = true;
          try {
            const d = await api('POST', '/api/login', {
              telephone: form.elements.telephone.value,
              motdepasse: form.elements.motdepasse.value
            });
            saveToken(d.token);
            me = d.user;
            go('/');
          } catch (ex) {
            err.textContent = ex.message;
          } finally {
            btn.disabled = false;
          }
        }
      },
      field('telephone', 'Numéro de téléphone', { type: 'tel', autocomplete: 'tel', placeholder: '+509 0000 0000' }),
      field('motdepasse', 'Mot de passe', {
        type: 'password',
        autocomplete: 'current-password',
        placeholder: 'Ton mot de passe'
      }),
      err,
      btn
    );
    mount(
      h(
        'main',
        { class: 'screen auth' },
        h('div', { class: 'brand big' }, h('img', { src: '/logo.png', alt: '' }), h('span', null, 'JNS')),
        h('h1', null, 'Content de te revoir'),
        h('p', { class: 'lead' }, 'Connecte-toi pour retrouver tes messages.'),
        form,
        h('p', { class: 'alt' }, 'Pas encore de compte ? ', h('a', { href: '#/signup' }, 'Créer un compte')),
        h('p', { class: 'tagline' }, 'JNS : rapprocher les personnes, un message à la fois.')
      )
    );
  }

  /* ---------- Navigation du bas ---------- */
  function bottomNav(active) {
    const item = (href, ic, label, key) =>
      h('a', { href, 'aria-current': active === key ? 'page' : false }, icon(ic), label);
    return h(
      'nav',
      { class: 'nav', 'aria-label': 'Navigation principale' },
      item('#/', 'chat', 'Messages', 'all'),
      item('#/groups', 'group', 'Groupes', 'group'),
      item('#/profile', 'user', 'Profil', 'profile')
    );
  }

  /* ---------- Liste des conversations ---------- */
  function viewList(filter) {
    let query = '';
    const list = h('div', { class: 'list' });
    const search = h('input', {
      class: 'search',
      id: 'rech',
      type: 'search',
      placeholder: 'Rechercher une personne ou un groupe',
      autocomplete: 'off',
      oninput: (e) => {
        query = e.target.value.trim().toLowerCase();
        draw();
      }
    });
    const newBtn = h(
      'a',
      {
        class: 'icon-btn',
        href: filter === 'group' ? '#/newgroup' : '#/new',
        'aria-label': filter === 'group' ? 'Nouveau groupe' : 'Nouveau message'
      },
      icon('plus')
    );

    function tabs() {
      const t = (key, label, href) =>
        h(
          'button',
          { class: 'tab', type: 'button', 'aria-pressed': String(filter === key), onclick: () => go(href) },
          label
        );
      return h('div', { class: 'tabs' }, t('all', 'Tous', '/'), t('group', 'Groupes', '/groups'));
    }

    function draw() {
      let items = convs.filter((c) => filter === 'all' || c.type === 'group');
      if (query) items = items.filter((c) => c.name.toLowerCase().includes(query));
      if (!items.length) {
        list.replaceChildren(
          h(
            'div',
            { class: 'empty' },
            query
              ? 'Aucun résultat.'
              : filter === 'group'
              ? 'Aucun groupe pour le moment. Touche « + » pour en créer un.'
              : 'Aucune conversation pour le moment. Touche « + » pour écrire à quelqu’un.'
          )
        );
        return;
      }
      list.replaceChildren(
        ...items.map((c) => {
          const lm = c.lastMessage;
          let preview = 'Aucun message';
          if (lm) {
            const mine = lm.senderId === me.id;
            preview = (c.type === 'group' || mine ? (mine ? 'Toi' : lm.senderName) + ' : ' : '') + lm.text;
          }
          return h(
            'a',
            { class: 'row', href: '#/c/' + c.id },
            avatar(c.initials, c.id, { group: c.type === 'group' }),
            h('div', { class: 'row-main' }, h('div', { class: 'row-name' }, c.name), h('div', { class: 'row-preview' }, preview)),
            h(
              'div',
              { class: 'row-meta' },
              lm ? h('div', { class: 'row-time' + (c.unread ? ' unread' : '') }, listTime(lm.createdAt)) : null,
              c.unread ? h('div', { class: 'badge', 'aria-label': c.unread + ' non lus' }, c.unread > 99 ? '99+' : c.unread) : null
            )
          );
        })
      );
    }

    mount(
      h(
        'main',
        { class: 'screen' },
        h(
          'div',
          { class: 'top' },
          h('div', { class: 'top-row' }, h('h1', null, filter === 'group' ? 'Groupes' : 'Messages'), newBtn),
          h('label', { class: 'sr-only', for: 'rech' }, 'Rechercher'),
          search,
          tabs()
        ),
        list,
        bottomNav(filter === 'group' ? 'group' : 'all')
      )
    );
    listRender = draw;
    draw();
    loadConvs().catch(() => {});
  }

  /* ---------- Choisir des personnes (nouveau message / nouveau groupe) ---------- */
  function viewPick(mode) {
    const picked = new Map(); // id -> user
    let timer = null;
    let seq = 0;
    const err = h('p', { class: 'error', role: 'alert' });
    const results = h('div', { class: 'list' });
    const chipsBox = h('div', { class: 'chips' });
    const nameInput = h('input', { id: 'gname', type: 'text', maxlength: 50, placeholder: 'Ex. : Famille', autocomplete: 'off' });
    const createBtn = h('button', { class: 'btn', type: 'button' }, 'Créer le groupe');

    function drawChips() {
      chipsBox.replaceChildren(
        ...[...picked.values()].map((u) =>
          h(
            'button',
            {
              class: 'pick',
              type: 'button',
              'aria-label': `Retirer ${u.prenom} ${u.nom}`,
              onclick: () => {
                picked.delete(u.id);
                drawChips();
                lastUsers && drawResults(lastUsers);
              }
            },
            `${u.prenom} ${u.nom}`,
            icon('close', 16)
          )
        )
      );
      createBtn.disabled = picked.size === 0;
    }

    let lastUsers = null;
    function drawResults(users) {
      lastUsers = users;
      if (!users.length) {
        results.replaceChildren(h('div', { class: 'empty' }, 'Aucune personne trouvée.'));
        return;
      }
      results.replaceChildren(
        ...users.map((u) => {
          const common = [avatar(u.initials, u.id), h('div', { class: 'row-main' }, h('div', { class: 'row-name' }, `${u.prenom} ${u.nom}`), h('div', { class: 'row-preview' }, 'Numéro ' + u.phoneHint))];
          if (mode === 'private') {
            return h(
              'button',
              {
                class: 'row',
                type: 'button',
                onclick: async () => {
                  err.textContent = '';
                  try {
                    const d = await api('POST', '/api/conversations/private', { userId: u.id });
                    go('/c/' + d.conversation.id);
                  } catch (ex) {
                    err.textContent = ex.message;
                  }
                }
              },
              ...common
            );
          }
          const on = picked.has(u.id);
          return h(
            'button',
            {
              class: 'row',
              type: 'button',
              'aria-pressed': String(on),
              onclick: () => {
                if (picked.has(u.id)) picked.delete(u.id);
                else picked.set(u.id, u);
                drawChips();
                drawResults(lastUsers);
              }
            },
            ...common,
            h('div', { class: 'check' }, on ? icon('check', 16) : null)
          );
        })
      );
    }

    const search = h('input', {
      class: 'search',
      id: 'qusers',
      type: 'search',
      placeholder: 'Nom, prénom ou numéro complet',
      autocomplete: 'off',
      oninput: (e) => {
        clearTimeout(timer);
        const term = e.target.value.trim();
        if (term.length < 2) {
          lastUsers = null;
          results.replaceChildren(h('div', { class: 'empty' }, 'Tape au moins 2 lettres pour chercher.'));
          return;
        }
        timer = setTimeout(async () => {
          const mine = ++seq;
          try {
            const d = await api('GET', '/api/users?q=' + encodeURIComponent(term));
            if (mine === seq) {
              err.textContent = '';
              drawResults(d.users);
            }
          } catch (ex) {
            err.textContent = ex.message;
          }
        }, 250);
      }
    });

    createBtn.addEventListener('click', async () => {
      err.textContent = '';
      createBtn.disabled = true;
      try {
        const d = await api('POST', '/api/groups', { name: nameInput.value, memberIds: [...picked.keys()] });
        go('/c/' + d.conversation.id);
      } catch (ex) {
        err.textContent = ex.message;
        createBtn.disabled = picked.size === 0;
      }
    });

    const back = mode === 'group' ? '/groups' : '/';
    mount(
      h(
        'main',
        { class: 'screen' },
        h(
          'div',
          { class: 'chat-head' },
          h('a', { class: 'icon-btn plain', href: '#' + back, 'aria-label': 'Retour' }, icon('back', 24)),
          h('div', { class: 'who' }, h('b', null, mode === 'group' ? 'Nouveau groupe' : 'Nouveau message'))
        ),
        mode === 'group'
          ? h('div', { class: 'form pad' }, h('div', { class: 'field' }, h('label', { for: 'gname' }, 'Nom du groupe'), nameInput))
          : null,
        h('div', { class: 'top', style: 'padding-top:' + (mode === 'group' ? '0' : '16px') }, h('label', { class: 'sr-only', for: 'qusers' }, 'Rechercher une personne'), search),
        mode === 'group' ? h('p', { class: 'hint' }, 'Choisis les personnes à ajouter :') : null,
        mode === 'group' ? h('div', { style: 'padding-top:8px' }, chipsBox) : null,
        results,
        h('div', { style: 'padding:8px 24px 0' }, err),
        mode === 'group' ? h('div', { style: 'padding:8px 24px 24px' }, createBtn) : null
      )
    );
    results.replaceChildren(h('div', { class: 'empty' }, 'Tape au moins 2 lettres pour chercher.'));
    drawChips();
    search.focus();
  }

  /* ---------- Chat ---------- */
  async function viewChat(id) {
    const msgs = h('div', { class: 'msgs', role: 'log', 'aria-live': 'polite', 'aria-label': 'Messages' });
    const title = h('b', null, '…');
    const sub = h('span', null, '');
    let headAvatar = h('div');
    const input = h('input', {
      id: 'msg',
      type: 'text',
      placeholder: 'Écrire un message',
      autocomplete: 'off',
      maxlength: 2000
    });
    const sendBtn = h('button', { class: 'icon-btn', type: 'submit', 'aria-label': 'Envoyer' }, icon('send'));
    const err = h('p', { class: 'error', role: 'alert', style: 'padding:0 16px' });
    let info = null;
    let list = []; // messages affichés
    let hasMore = false;
    const seen = new Set();

    function bubble(m, prev) {
      const mine = m.senderId === me.id;
      const showName = !mine && info && info.type === 'group';
      return h(
        'div',
        { class: 'bubble ' + (mine ? 'out' : 'in') },
        showName ? h('div', { class: 'sender', style: 'color:' + PALETTE[m.senderId % PALETTE.length][1] }, m.senderName) : null,
        h('div', { class: 'text' }, m.text),
        h('div', { class: 'time' }, fmtTime(m.createdAt))
      );
    }

    function draw(keepScroll) {
      const prevHeight = msgs.scrollHeight;
      const prevTop = msgs.scrollTop;
      const nodes = [];
      if (hasMore) {
        nodes.push(h('button', { class: 'older', type: 'button', onclick: loadOlder }, 'Messages plus anciens'));
      }
      if (!list.length) {
        nodes.push(h('div', { class: 'sys' }, 'Aucun message. Écris le premier !'));
      }
      let lastDay = null;
      list.forEach((m, i) => {
        const k = dayKey(m.createdAt);
        if (k !== lastDay) {
          nodes.push(h('div', { class: 'chip' }, dayLabel(m.createdAt)));
          lastDay = k;
        }
        nodes.push(bubble(m, list[i - 1]));
      });
      msgs.replaceChildren(...nodes);
      if (keepScroll) msgs.scrollTop = prevTop + (msgs.scrollHeight - prevHeight);
      else msgs.scrollTop = msgs.scrollHeight;
    }

    function add(m) {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      const nearBottom = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 120 || m.senderId === me.id;
      list.push(m);
      list.sort((a, b) => a.id - b.id);
      draw(!nearBottom);
    }

    async function loadOlder() {
      if (!list.length) return;
      try {
        const d = await api('GET', `/api/conversations/${id}/messages?before=${list[0].id}&limit=50`);
        for (const m of d.messages) seen.add(m.id);
        list = d.messages.concat(list);
        hasMore = d.hasMore;
        draw(true);
      } catch (ex) {
        err.textContent = ex.message;
      }
    }

    async function load() {
      const [meta, page] = await Promise.all([
        api('GET', '/api/conversations/' + id),
        api('GET', `/api/conversations/${id}/messages?limit=50`)
      ]);
      info = meta.conversation;
      title.textContent = info.name;
      const names = meta.members.filter((u) => u.id !== me.id).map((u) => u.prenom);
      sub.textContent =
        info.type === 'group'
          ? `${info.memberCount} membres : Toi${names.length ? ', ' + names.join(', ') : ''}`
          : 'Message privé';
      headAvatar.replaceWith((headAvatar = avatar(info.initials, info.id, { group: info.type === 'group', size: 'small' })));
      list = page.messages;
      hasMore = page.hasMore;
      seen.clear();
      for (const m of list) seen.add(m.id);
      draw(false);
      api('POST', `/api/conversations/${id}/read`).then(refreshList).catch(() => {});
    }

    const form = h(
      'form',
      {
        class: 'composer',
        onsubmit: async (e) => {
          e.preventDefault();
          const text = input.value.trim();
          if (!text) return;
          err.textContent = '';
          sendBtn.disabled = true;
          try {
            const d = await api('POST', `/api/conversations/${id}/messages`, { text });
            input.value = '';
            add(d.message);
          } catch (ex) {
            err.textContent = ex.message;
          } finally {
            sendBtn.disabled = false;
            input.focus();
          }
        }
      },
      h('label', { class: 'sr-only', for: 'msg' }, 'Écrire un message'),
      input,
      sendBtn
    );

    mount(
      h(
        'main',
        { class: 'screen' },
        h(
          'div',
          { class: 'chat-head' },
          h('a', { class: 'icon-btn plain', href: '#/', 'aria-label': 'Retour aux conversations' }, icon('back', 24)),
          headAvatar,
          h('div', { class: 'who' }, title, sub)
        ),
        msgs,
        err,
        form
      )
    );

    chat = { id, add, reload: () => load().catch(() => {}) };
    try {
      await load();
    } catch (ex) {
      if (chat && chat.id === id) {
        msgs.replaceChildren(h('div', { class: 'empty' }, ex.message));
      }
      return;
    }
    input.focus();
  }

  /* ---------- Notifications push ---------- */
  function base64UrlToBytes(base64Url) {
    const padding = '='.repeat((4 - base64Url.length % 4) % 4);
    const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    return Uint8Array.from([...raw].map((ch) => ch.charCodeAt(0)));
  }
  async function enableNotifications(button, status) {
    button.disabled = true;
    status.textContent = 'Activation en cours…';
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window))
        throw new Error('Ce navigateur ne prend pas en charge les notifications push. Sur iPhone, installe JNS sur l’écran d’accueil et ouvre cette icône.');
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Autorise les notifications dans les réglages du navigateur.');
      const cfg = await api('GET', '/api/push/public-key');
      if (!cfg.enabled || !cfg.publicKey) throw new Error('Le serveur JNS doit encore être configuré pour les notifications push.');
      const registration = await navigator.serviceWorker.register('/sw.js');
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(cfg.publicKey) });
      await api('POST', '/api/push/subscribe', { subscription: subscription.toJSON() });
      status.textContent = 'Notifications activées. Tu recevras une alerte quand un nouveau message arrive.';
      button.textContent = 'Notifications activées';
    } catch (e) {
      status.textContent = e.message || 'Impossible d’activer les notifications.';
      button.disabled = false;
    }
  }

  /* ---------- Profil ---------- */
  function viewProfile() {
    mount(
      h(
        'main',
        { class: 'screen' },
        h(
          'div',
          { class: 'profile' },
          avatar(((me.prenom[0] || '') + (me.nom[0] || '')).toUpperCase(), me.id, { size: 'big' }),
          h('h2', null, `${me.prenom} ${me.nom}`),
          h('p', null, me.telephone),
          h('p', null, me.age + ' ans'),
          (() => { const status = h('p', { class: 'muted', role: 'status' }, 'Active les alertes pour être prévenu des nouveaux messages.'); const button = h('button', { class: 'btn', type: 'button', onclick: () => enableNotifications(button, status) }, 'Activer les notifications'); return h('section', { class: 'notification-settings' }, button, status); })(),
          h('button', { class: 'btn ghost', type: 'button', onclick: logout }, 'Se déconnecter')
        ),
        bottomNav('profile')
      )
    );
  }

  route();
})();
