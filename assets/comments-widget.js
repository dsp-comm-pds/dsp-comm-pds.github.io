/* DSP커뮤니케이션 공용 댓글 위젯 (index · stock · partner) — Cloudflare Workers + D1 실시간 댓글 */
(function () {
  'use strict';

  var root = document.getElementById('cmtRoot') || document.getElementById('comments');
  if (!root) return;
  var API = root.getAttribute('data-api');
  var SLUG = root.getAttribute('data-slug');
  if (!API || !SLUG) return;

  var listEl = document.getElementById('cmtList');
  var countEl = document.getElementById('cmtCount');
  var form = document.getElementById('cmtNewForm');
  var nameEl = document.getElementById('cmtName');
  var pwEl = document.getElementById('cmtPw');
  var bodyEl = document.getElementById('cmtBody');
  var secretEl = document.getElementById('cmtSecret');
  var submitBtn = document.getElementById('cmtSubmit');
  var submitTxt = submitBtn ? submitBtn.querySelector('.cmt-submit-txt') : null;
  var statusEl = document.getElementById('cmtStatus');
  var lenEl = document.getElementById('cmtLen');

  var comments = [];        // 서버가 내려준 공개 목록(비밀글은 마스킹된 상태)
  var fullById = {};        // 비밀번호로 열람한 비밀 스레드의 전체 댓글
  var unlockPw = {};        // threadRootId → 열람에 성공한 비밀번호 (메모리에만 보관)
  var unlockErr = {};       // cid → 열람 오류 메시지
  var replyDrafts = {};     // cid → { name, pw, body }
  var delDrafts = {};       // cid → 비밀번호
  var openReplyId = null;
  var openDeleteId = null;
  var sending = false;
  var replySending = false;
  var deleteSending = false;
  var lastSig = '';
  var freshId = null;
  var pollTimer = null;

  // ───────────── 유틸 ─────────────
  function trim(v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, ''); }
  function rawTrim(v) { return String(v == null ? '' : v).replace(/^\s+|\s+$/g, ''); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var diff = Math.floor((now.getTime() - d.getTime()) / 1000);
    if (diff >= 0 && diff < 10) return '방금 전';
    if (diff >= 0 && diff < 60) return diff + '초 전';
    if (diff >= 0 && diff < 3600) return Math.floor(diff / 60) + '분 전';
    if (diff >= 0 && diff < 86400) return Math.floor(diff / 3600) + '시간 전';
    try {
      var parts = new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      }).formatToParts(d);
      var o = {};
      for (var i = 0; i < parts.length; i++) o[parts[i].type] = parts[i].value;
      return o.year + '.' + o.month + '.' + o.day + '. ' + o.hour + ':' + o.minute;
    } catch (e) {
      return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate()) + '. ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
  }

  function api(path, opts) {
    opts = opts || {};
    var init = {
      method: opts.method || 'GET',
      headers: { 'Accept': 'application/json' },
      cache: 'no-store'
    };
    if (opts.body) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(API + path, init).then(function (r) {
      return r.text().then(function (t) {
        var d = null;
        try { d = t ? JSON.parse(t) : null; } catch (e) { d = null; }
        if (!d || typeof d !== 'object') d = { ok: false, error: '서버 응답을 읽을 수 없습니다.' };
        d._status = r.status;
        return d;
      });
    }).catch(function () {
      return { ok: false, error: '네트워크 연결이 원활하지 않아요. 잠시 후 다시 시도해 주세요.', _status: 0 };
    });
  }

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.className = 'cmt-status' + (kind === 'err' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
  }
  function updateLen() {
    if (lenEl && bodyEl) lenEl.textContent = bodyEl.value.length + ' / 1,000';
  }
  function setSending(on) {
    sending = !!on;
    if (!submitBtn) return;
    submitBtn.disabled = !!on;
    submitBtn.classList.toggle('is-loading', !!on);
    submitBtn.setAttribute('aria-busy', on ? 'true' : 'false');
    if (submitTxt) submitTxt.textContent = on ? '등록 중…' : '댓글 등록';
  }

  // ───────────── 목록 상태 ─────────────
  function topLevel() {
    return comments.filter(function (c) { return c.parent_id == null; })
      .sort(function (a, b) { return a.id - b.id; });
  }
  function repliesOf(rootId) {
    return comments.filter(function (c) { return c.parent_id === rootId; })
      .sort(function (a, b) { return a.id - b.id; });
  }
  function threadSecret(rootId) {
    for (var i = 0; i < comments.length; i++) {
      if (comments[i].id === rootId) return !!comments[i].is_secret;
    }
    return !!fullById[rootId];
  }

  // ───────────── 렌더 ─────────────
  function lockedNode(c, rootId, isReply) {
    var art = el('article', 'cmt-item is-locked2' + (isReply ? ' is-reply' : ''));
    art.setAttribute('data-cid', String(c.id));
    var head = el('div', 'cmt-head');
    var who = el('div', 'cmt-who');
    who.appendChild(el('strong', 'cmt-author', '비밀 댓글'));
    who.appendChild(el('span', 'cmt-badge secret', '🔒 비밀글'));
    head.appendChild(who);
    var tm = el('time', 'cmt-time', fmtTime(c.created_at));
    tm.setAttribute('datetime', c.created_at || '');
    head.appendChild(tm);
    art.appendChild(head);

    var box = el('div', 'cmt-locked');
    box.appendChild(el('p', 'cmt-lockmsg', '🔒 비밀 댓글입니다.'));
    box.appendChild(el('p', 'cmt-locksub', '작성자와 대표님만 내용을 볼 수 있어요. 작성할 때 입력한 비밀번호를 넣으면 열람됩니다.'));
    var uf = el('form', 'cmt-unlock');
    uf.setAttribute('data-unlock', String(c.id));
    var inp = document.createElement('input');
    inp.className = 'cmt-input';
    inp.type = 'password';
    inp.maxLength = 32;
    inp.autocomplete = 'current-password';
    inp.placeholder = '비밀번호';
    inp.setAttribute('aria-label', '비밀 댓글 비밀번호');
    var btn = el('button', 'cmt-btn', '열람');
    btn.type = 'submit';
    uf.appendChild(inp);
    uf.appendChild(btn);
    box.appendChild(uf);
    var msg = el('p', 'cmt-msg', unlockErr[c.id] || '');
    msg.setAttribute('data-unlock-msg', '1');
    box.appendChild(msg);
    art.appendChild(box);

    if (!isReply) {
      var kids = repliesOf(rootId);
      if (kids.length) art.appendChild(el('p', 'cmt-reply-note', '비밀 답글 ' + kids.length + '개가 이어져 있어요. 열람하면 함께 보입니다.'));
    }
    return art;
  }

  function deleteBox(f, rootId) {
    var wrap = el('div', 'cmt-delarea');
    var fm = el('form', 'cmt-delbox');
    fm.setAttribute('data-del', String(f.id));
    fm.setAttribute('data-root', String(rootId));
    var inp = document.createElement('input');
    inp.className = 'cmt-input';
    inp.type = 'password';
    inp.maxLength = 32;
    inp.autocomplete = 'current-password';
    inp.placeholder = '비밀번호 확인';
    inp.setAttribute('aria-label', '삭제용 비밀번호');
    inp.value = delDrafts[f.id] || '';
    inp.setAttribute('data-f', 'delpw');
    var ok = el('button', 'cmt-btn', '삭제 확인');
    ok.type = 'submit';
    var cancel = el('button', 'cmt-act', '취소');
    cancel.type = 'button';
    cancel.setAttribute('data-act', 'del-cancel');
    fm.appendChild(inp);
    fm.appendChild(ok);
    fm.appendChild(cancel);
    wrap.appendChild(fm);
    var msg = el('p', 'cmt-msg', '');
    msg.setAttribute('data-delmsg', '1');
    wrap.appendChild(msg);
    return wrap;
  }

  function replyForm(c, rootId) {
    var isSecretThread = threadSecret(rootId);
    var d = replyDrafts[c.id] || {};
    var fm = el('form', 'cmt-reply-form');
    fm.setAttribute('data-reply-form', String(c.id));
    fm.setAttribute('data-root', String(rootId));
    fm.setAttribute('novalidate', '');

    var row = el('div', 'cmt-row');
    var f1 = el('div', 'cmt-field');
    var l1 = el('label', 'cmt-label', '이름');
    l1.setAttribute('for', 'rvName' + c.id);
    var i1 = document.createElement('input');
    i1.className = 'cmt-input'; i1.id = 'rvName' + c.id; i1.type = 'text'; i1.maxLength = 20; i1.autocomplete = 'name'; i1.placeholder = '예: 홍길동';
    i1.value = d.name || '';
    i1.setAttribute('data-f', 'name');
    f1.appendChild(l1); f1.appendChild(i1);
    var f2 = el('div', 'cmt-field');
    var l2 = el('label', 'cmt-label', '비밀번호');
    l2.setAttribute('for', 'rvPw' + c.id);
    var i2 = document.createElement('input');
    i2.className = 'cmt-input'; i2.id = 'rvPw' + c.id; i2.type = 'password'; i2.maxLength = 32; i2.autocomplete = 'new-password'; i2.placeholder = '4~32자';
    i2.value = d.pw || '';
    i2.setAttribute('data-f', 'pw');
    f2.appendChild(l2); f2.appendChild(i2);
    row.appendChild(f1); row.appendChild(f2);
    fm.appendChild(row);

    var f3 = el('div', 'cmt-field');
    var l3 = el('label', 'cmt-label', '답글 내용');
    l3.setAttribute('for', 'rvBody' + c.id);
    var ta = document.createElement('textarea');
    ta.className = 'cmt-input'; ta.id = 'rvBody' + c.id; ta.rows = 3; ta.maxLength = 1000; ta.placeholder = '답글 내용을 입력해 주세요.';
    ta.value = d.body || '';
    ta.setAttribute('data-f', 'body');
    f3.appendChild(l3); f3.appendChild(ta);
    fm.appendChild(f3);

    if (isSecretThread) fm.appendChild(el('p', 'cmt-reply-note', '비밀글 스레드의 답글은 자동으로 비밀 처리됩니다.'));

    var acts = el('div', 'cmt-acts');
    var ok = el('button', 'cmt-btn', '답글 등록');
    ok.type = 'submit';
    var cancel = el('button', 'cmt-act', '취소');
    cancel.type = 'button';
    cancel.setAttribute('data-act', 'reply-cancel');
    acts.appendChild(ok); acts.appendChild(cancel);
    fm.appendChild(acts);

    var msg = el('p', 'cmt-msg', '');
    msg.setAttribute('data-reply-msg', '1');
    fm.appendChild(msg);
    return fm;
  }

  function itemNode(c, rootId, isReply) {
    var full = fullById[c.id];
    if (!full && c.is_secret) return lockedNode(c, rootId, isReply);
    var f = full || c;

    var art = el('article', 'cmt-item' + (f.is_admin ? ' is-admin' : '') + (isReply ? ' is-reply' : ''));
    art.setAttribute('data-cid', String(f.id));

    var head = el('div', 'cmt-head');
    var ava = el('span', 'cmt-ava' + (f.is_admin ? ' dsp' : ''), f.is_admin ? 'DSP' : (String(f.author || '?').trim().charAt(0) || '?'));
    ava.setAttribute('aria-hidden', 'true');
    head.appendChild(ava);
    var who = el('div', 'cmt-who');
    who.appendChild(el('strong', 'cmt-author', f.author));
    if (f.is_admin) who.appendChild(el('span', 'cmt-badge admin', '공식 답글'));
    if (f.is_secret) who.appendChild(el('span', 'cmt-badge secret', '🔒 비밀글'));
    head.appendChild(who);
    var tm = el('time', 'cmt-time', fmtTime(f.created_at));
    tm.setAttribute('datetime', f.created_at || '');
    head.appendChild(tm);
    art.appendChild(head);

    art.appendChild(el('p', 'cmt-body', f.body));

    var acts = el('div', 'cmt-acts');
    var rb = el('button', 'cmt-act reply', openReplyId === String(f.id) ? '답글 닫기' : '↳ 답글');
    rb.type = 'button';
    rb.setAttribute('data-act', 'reply');
    rb.setAttribute('data-id', String(f.id));
    rb.setAttribute('data-root', String(rootId));
    acts.appendChild(rb);
    var db = el('button', 'cmt-act del', '삭제');
    db.type = 'button';
    db.setAttribute('data-act', 'delete');
    db.setAttribute('data-id', String(f.id));
    db.setAttribute('data-root', String(rootId));
    acts.appendChild(db);
    art.appendChild(acts);

    if (openDeleteId === String(f.id)) art.appendChild(deleteBox(f, rootId));
    if (openReplyId === String(f.id)) art.appendChild(replyForm(f, rootId));
    return art;
  }

  function render() {
    if (!listEl) return;
    var tops = topLevel();
    if (countEl) countEl.textContent = comments.length ? (comments.length + '개') : '';
    listEl.textContent = '';
    if (!tops.length) {
      listEl.appendChild(el('p', 'cmt-empty', '아직 댓글이 없어요. 첫 댓글을 남겨 보세요.'));
      return;
    }
    for (var i = 0; i < tops.length; i++) {
      var t = tops[i];
      var card = itemNode(t, t.id, false);
      var kids = repliesOf(t.id);
      if (kids.length && (fullById[t.id] || !t.is_secret)) {
        var wrap = el('div', 'cmt-replies');
        for (var j = 0; j < kids.length; j++) wrap.appendChild(itemNode(kids[j], t.id, true));
        card.appendChild(wrap);
      }
      listEl.appendChild(card);
    }
    if (freshId != null) {
      var n = listEl.querySelector('[data-cid="' + freshId + '"]');
      if (n) {
        n.classList.add('is-new');
        try { n.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { try { n.scrollIntoView(); } catch (e2) {} }
      }
      freshId = null;
    }
  }

  // ───────────── 데이터 ─────────────
  function reload() {
    return api('/api/comments?slug=' + encodeURIComponent(SLUG)).then(function (res) {
      if (!res.ok) {
        if (!comments.length && listEl) {
          listEl.textContent = '';
          listEl.appendChild(el('p', 'cmt-empty', '댓글을 불러오지 못했어요. 잠시 후 자동으로 다시 시도합니다.'));
        }
        return false;
      }
      comments = Array.isArray(res.comments) ? res.comments : [];
      lastSig = JSON.stringify(comments);
      render();
      return true;
    });
  }

  function doUnlock(cid, password, silent) {
    return api('/api/comments/' + cid + '/unlock', { method: 'POST', body: { password: password } }).then(function (res) {
      if (!res.ok) {
        if (!silent) {
          unlockErr[cid] = res.error || '비밀번호가 맞지 않습니다.';
          render();
        }
        return null;
      }
      var arr = res.comments || [];
      for (var i = 0; i < arr.length; i++) fullById[arr[i].id] = arr[i];
      var rid = res.root_id || cid;
      unlockPw[rid] = password;
      delete unlockErr[cid];
      delete unlockErr[rid];
      return rid;
    });
  }

  function submitReply(fm) {
    if (replySending) return;
    var cid = fm.getAttribute('data-reply-form');
    var rootId = Number(fm.getAttribute('data-root'));
    var nameIn = fm.querySelector('[data-f="name"]');
    var pwIn = fm.querySelector('[data-f="pw"]');
    var bodyIn = fm.querySelector('[data-f="body"]');
    var msg = fm.querySelector('[data-reply-msg]');
    var name = trim(nameIn ? nameIn.value : '');
    var pw = pwIn ? pwIn.value : '';
    var body = rawTrim(bodyIn ? bodyIn.value : '');
    function fail(m) { if (msg) msg.textContent = m; return false; }
    if (!name) { fail('이름을 입력해 주세요.'); if (nameIn) nameIn.focus(); return; }
    if (name.length > 20) { fail('이름은 20자 이하로 입력해 주세요.'); if (nameIn) nameIn.focus(); return; }
    if (pw.length < 4 || pw.length > 32) { fail('비밀번호는 4~32자로 입력해 주세요.'); if (pwIn) pwIn.focus(); return; }
    if (!body) { fail('답글 내용을 입력해 주세요.'); if (bodyIn) bodyIn.focus(); return; }
    if (body.length > 1000) { fail('답글은 1,000자 이하로 입력해 주세요.'); if (bodyIn) bodyIn.focus(); return; }

    var payload = { slug: SLUG, author: name, password: pw, body: body, parent_id: rootId };
    if (threadSecret(rootId)) {
      if (!unlockPw[rootId]) { fail('비밀글 비밀번호를 먼저 확인해 주세요.'); return; }
      payload.parent_password = unlockPw[rootId];
    }
    replySending = true;
    var btn = fm.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    api('/api/comments', { method: 'POST', body: payload }).then(function (res) {
      replySending = false;
      if (btn) btn.disabled = false;
      if (!res.ok) { fail(res.error || '답글을 등록하지 못했어요. 잠시 후 다시 시도해 주세요.'); return; }
      var secretThread = threadSecret(rootId);
      delete replyDrafts[cid];
      openReplyId = null;
      var p = reload();
      if (secretThread) p = p.then(function () { return doUnlock(rootId, unlockPw[rootId], true); });
      p.then(function () {
        freshId = res.id;
        render();
        setStatus('답글이 등록됐어요.', 'ok');
      });
    });
  }

  function submitDelete(fm) {
    if (deleteSending) return;
    var id = Number(fm.getAttribute('data-del'));
    var pwIn = fm.querySelector('input');
    var pw = pwIn ? pwIn.value : '';
    var msg = fm.parentNode ? fm.parentNode.querySelector('[data-delmsg]') : null;
    if (pw.length < 4) { if (msg) msg.textContent = '비밀번호를 4자 이상 입력해 주세요.'; return; }
    deleteSending = true;
    var btn = fm.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    api('/api/comments/' + id + '/delete', { method: 'POST', body: { password: pw } }).then(function (res) {
      deleteSending = false;
      if (btn) btn.disabled = false;
      if (!res.ok) { if (msg) msg.textContent = res.error || '삭제하지 못했어요.'; return; }
      delete delDrafts[id];
      openDeleteId = null;
      if (openReplyId === String(id)) openReplyId = null;
      setStatus('댓글을 삭제했어요.', 'ok');
      reload();
    });
  }

  // ───────────── 이벤트: 목록 ─────────────
  if (listEl) {
    listEl.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
      if (!t) return;
      var act = t.getAttribute('data-act');
      if (act === 'reply') {
        var id = t.getAttribute('data-id');
        if (openReplyId === id) { openReplyId = null; }
        else { openReplyId = id; openDeleteId = null; }
        render();
        if (openReplyId) {
          var f = listEl.querySelector('form[data-reply-form="' + id + '"]');
          if (f) { var fi = f.querySelector('[data-f="body"]'); if (fi) { try { fi.focus(); } catch (e1) {} } }
        }
        return;
      }
      if (act === 'reply-cancel') {
        var rc = t.closest('form');
        if (rc) replyDrafts[rc.getAttribute('data-reply-form')] = {};
        openReplyId = null;
        render();
        return;
      }
      if (act === 'delete') {
        var did = t.getAttribute('data-id');
        openDeleteId = (openDeleteId === String(did)) ? null : String(did);
        if (openDeleteId) openReplyId = null;
        render();
        if (openDeleteId) {
          var df = listEl.querySelector('form[data-del="' + did + '"] input');
          if (df) { try { df.focus(); } catch (e2) {} }
        }
        return;
      }
      if (act === 'del-cancel') {
        openDeleteId = null;
        render();
        return;
      }
    });

    listEl.addEventListener('input', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var rf = t.closest('form[data-reply-form]');
      if (rf) {
        var rid = rf.getAttribute('data-reply-form');
        var key = t.getAttribute('data-f');
        if (!key) return;
        if (!replyDrafts[rid]) replyDrafts[rid] = {};
        replyDrafts[rid][key] = t.value;
        return;
      }
      var df = t.closest('form[data-del]');
      if (df) delDrafts[df.getAttribute('data-del')] = t.value;
    });

    listEl.addEventListener('submit', function (e) {
      var fm = e.target;
      if (!fm || !fm.getAttribute) return;
      if (fm.hasAttribute('data-unlock')) {
        e.preventDefault();
        var cid = fm.getAttribute('data-unlock');
        var inp = fm.querySelector('input');
        var pw = inp ? inp.value : '';
        if (pw.length < 4) { unlockErr[cid] = '비밀번호를 4자 이상 입력해 주세요.'; render(); return; }
        var btn = fm.querySelector('button');
        if (btn) btn.disabled = true;
        doUnlock(Number(cid), pw, false).then(function (rid) {
          if (rid) render();
        });
        return;
      }
      if (fm.hasAttribute('data-reply-form')) {
        e.preventDefault();
        submitReply(fm);
        return;
      }
      if (fm.hasAttribute('data-del')) {
        e.preventDefault();
        submitDelete(fm);
        return;
      }
    });
  }

  // ───────────── 이벤트: 새 댓글 폼 ─────────────
  function clearFieldErr() {
    var els = [nameEl, pwEl, bodyEl];
    for (var i = 0; i < els.length; i++) if (els[i]) els[i].classList.remove('has-error');
  }
  if (bodyEl) bodyEl.addEventListener('input', function () { updateLen(); bodyEl.classList.remove('has-error'); });
  if (nameEl) nameEl.addEventListener('input', function () { nameEl.classList.remove('has-error'); });
  if (pwEl) pwEl.addEventListener('input', function () { pwEl.classList.remove('has-error'); });

  if (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (sending) return;
      clearFieldErr();
      setStatus('', '');
      var name = trim(nameEl ? nameEl.value : '');
      var pw = pwEl ? pwEl.value : '';
      var body = rawTrim(bodyEl ? bodyEl.value : '');
      if (!name) { if (nameEl) { nameEl.classList.add('has-error'); nameEl.focus(); } setStatus('이름을 입력해 주세요.', 'err'); return; }
      if (name.length > 20) { if (nameEl) { nameEl.classList.add('has-error'); nameEl.focus(); } setStatus('이름은 20자 이하로 입력해 주세요.', 'err'); return; }
      if (pw.length < 4 || pw.length > 32) { if (pwEl) { pwEl.classList.add('has-error'); pwEl.focus(); } setStatus('비밀번호는 4~32자로 입력해 주세요.', 'err'); return; }
      if (!body) { if (bodyEl) { bodyEl.classList.add('has-error'); bodyEl.focus(); } setStatus('댓글 내용을 입력해 주세요.', 'err'); return; }
      if (body.length > 1000) { if (bodyEl) { bodyEl.classList.add('has-error'); bodyEl.focus(); } setStatus('댓글은 1,000자 이하로 입력해 주세요.', 'err'); return; }
      var isSecret = !!(secretEl && secretEl.checked);
      setSending(true);
      api('/api/comments', {
        method: 'POST',
        body: { slug: SLUG, author: name, password: pw, body: body, is_secret: isSecret }
      }).then(function (res) {
        if (!res.ok) {
          setSending(false);
          setStatus(res.error || '댓글을 등록하지 못했어요. 잠시 후 다시 시도해 주세요.', 'err');
          return;
        }
        var newId = res.id;
        try { form.reset(); } catch (e1) {}
        updateLen();
        setSending(false);
        var p = reload();
        if (isSecret) p = p.then(function () { return doUnlock(newId, pw, true); });
        p.then(function () {
          freshId = newId;
          render();
          setStatus(isSecret ? '비밀글로 등록됐어요. 내 비밀번호로만 열람됩니다.' : '댓글이 등록됐어요.', 'ok');
        });
      });
    });
  }

  // ───────────── 실시간 갱신 (15초마다, 입력 중에는 건너뜀) ─────────────
  function isBusy() {
    if (sending || replySending || deleteSending) return true;
    if (openReplyId !== null || openDeleteId !== null) return true;
    var ae = document.activeElement;
    if (ae && listEl && listEl.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return true;
    return false;
  }
  function refreshSilently() {
    if (document.hidden || isBusy()) return;
    api('/api/comments?slug=' + encodeURIComponent(SLUG)).then(function (res) {
      if (!res.ok) return;
      var sig = JSON.stringify(res.comments);
      if (sig !== lastSig) {
        comments = Array.isArray(res.comments) ? res.comments : [];
        lastSig = sig;
        render();
      }
      // 열람해 둔 비밀 스레드는 새 답글(대표님 답글 등)이 달렸는지 조용히 다시 확인
      var roots = Object.keys(unlockPw);
      if (!roots.length) return;
      var changed = false;
      var chain = Promise.resolve();
      roots.forEach(function (rid) {
        chain = chain.then(function () {
          return api('/api/comments/' + rid + '/unlock', { method: 'POST', body: { password: unlockPw[rid] } }).then(function (r2) {
            if (!r2.ok) return;
            var arr = r2.comments || [];
            var before = JSON.stringify(arr);
            for (var i = 0; i < arr.length; i++) {
              if (JSON.stringify(fullById[arr[i].id] || null) !== JSON.stringify(arr[i])) changed = true;
              fullById[arr[i].id] = arr[i];
            }
            if (before === '[]') changed = true;
          });
        });
      });
      chain.then(function () { if (changed && !isBusy()) render(); });
    });
  }
  function schedulePoll() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(function () { refreshSilently(); schedulePoll(); }, 15000);
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refreshSilently();
  });

  // ───────────── 시작 ─────────────
  updateLen();
  reload();
  schedulePoll();
})();