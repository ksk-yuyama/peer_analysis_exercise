/**
 * AOI 他己分析ワーク（社員15名前後で同時に遊ぶ30分のワーク / GAS＋スプレッドシート）
 *
 * 正本：aoi-marketing/apps-script/peer-analysis/（UI＝Gemini、ここ＝Claude。README参照）
 * デプロイ：次のユーザーとして実行＝自分（yuyama@aoaoi.jp）／アクセス＝花形のドメイン内
 * URL：…/exec（参加者）／…/exec?mode=host（進行役。yuyama@aoaoi.jp だけ）
 *
 * データの置き場（2026-11-30 湯山さん了承：記録の残し方はA）
 *  - ワーク中：スクリプト プロパティ（S_回ID＝進行の状態と参加者、P_回ID_参加者ID＝その人の入力）
 *    「誰が誰にどのカード・コピーを付けたか」はここにだけあり、ワークを終えると消す
 *  - 終えたとき：シート「結果」に本人ごとの集計（自分の3枚・他の人の選択の集計・承認したコピー・最終コピー・メモ）、
 *    シート「回」に回の記録。却下されたコピーの本文と、付けた人は残さない
 *
 * 初回：エディタで setupSheets() を実行（シートを湯山さんのマイドライブに作り、IDをスクリプト プロパティに保存。共有しない）
 * AIは使わない（2026-11-30 決定）。コピーの候補はカードの言葉から画面で作る。
 */

const ALLOWED_DOMAINS = ['aoaoi.jp', 'aoaoi.work'];
const HOST_EMAILS = ['yuyama@aoaoi.jp']; // 進行役（管理者）。判定はサーバーで行う
const SPREADSHEET_NAME = '2026_MK_他己分析ワーク';
const PROP_SPREADSHEET_ID = 'SPREADSHEET_ID';
const VIEWPORT = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
const RE_ID = /^[A-Za-z0-9]{6,24}$/;
const STEP_MAX = 8;
const PICK = 3;           // 1人に選ぶカードの枚数（自分・他の人・予想）
const PEERS_PER_PERSON = 4; // 1人が選ぶ相手の人数
const COPIES_PER_PERSON = 2; // そのうち、コピーを書く相手の人数
const LIMITS = { name: 20, sessionName: 40, copy: 40, memo: 300, participants: 40, openSessions: 5 };
const COPY_TYPES = ['役割型', 'ギャップ型', '未来型'];

const SHEETS = { card: 'カード', session: '回', result: '結果' };
const HEADERS = {
  // Seed.js は Code.js より後に読み込まれることがあるので、使うときに読む
  get card() { return SEED_CARD_HEADERS; },
  session: ['session_id', 'name', 'created_at', 'closed_at', 'participants'],
  result: ['closed_at', 'session_id', 'session_name', 'email', 'name', 'late',
    'self_titles', 'guess_titles', 'voters', 'assigned', 'votes',
    'unaware_titles', 'matched_titles', 'uncommunicated_titles', 'guess_hits',
    'self_copy_type', 'self_copy', 'final_copy_type', 'final_copy',
    'approved_count', 'rejected_count', 'memo']
};

/* ==========================================================================
   Webアプリの入口
   ========================================================================== */
function doGet(e) {
  const email = currentEmail_();
  if (!isAllowed_(email)) {
    return HtmlService.createHtmlOutput(blockedHtml_('社用アカウントで開いてください', 'このアプリは、@aoaoi.jp・@aoaoi.work のアカウントだけで使えます。'))
      .setTitle('アクセス制限｜他己分析ワーク').addMetaTag('viewport', VIEWPORT);
  }
  const host = String((e && e.parameter && e.parameter.mode) || '') === 'host';
  if (host && !isHost_(email)) {
    return HtmlService.createHtmlOutput(blockedHtml_('進行役の画面は開けません', '参加する方は、URLの「?mode=host」を外して開いてください。'))
      .setTitle('アクセス制限｜他己分析ワーク').addMetaTag('viewport', VIEWPORT);
  }
  return HtmlService.createTemplateFromFile(host ? 'Host' : 'index').evaluate()
    .setTitle(host ? '進行役｜他己分析ワーク' : '他己分析ワーク｜AOI')
    .addMetaTag('viewport', VIEWPORT);
}

function include_(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

/* ==========================================================================
   参加者が呼ぶ関数（google.script.run）
   ========================================================================== */

/** 開いたとき：カード、受付中の回、自分が参加中の回、これまでの結果の件数 */
function getBoot() {
  const email = assertAllowed_();
  const r = readCards_();
  const sessions = openSessions_().map(s => ({ id: s.id, name: s.name, step: s.step }));
  let joined = null;
  sessions.forEach(s => {
    const core = loadCore_(s.id);
    const me = core && findByEmail_(core, email);
    if (me && !joined) joined = { sessionId: s.id, pid: me.pid };
  });
  return { cards: r.cards, warnings: r.warnings, sessions: sessions, joined: joined, isHost: isHost_(email), historyCount: myHistoryRows_(email).length };
}

/** 回に参加する（同じアカウントで開き直したら、同じ参加者として続きから） */
function joinSession(sessionId, name) {
  const email = assertAllowed_();
  sessionId = checkId_(sessionId);
  name = cleanText_(name, LIMITS.name);
  if (!name) throw new Error('NAME_REQUIRED');
  return withLock_(() => {
    const core = loadCore_(sessionId);
    if (!core || core.closed) throw new Error('SESSION_CLOSED');
    let me = findByEmail_(core, email);
    if (me) {
      me.name = name;
    } else {
      if (core.participants.length >= LIMITS.participants) throw new Error('FULL');
      me = { pid: newId_(10), email: email, name: name, late: !!core.assigned };
      core.participants.push(me);
    }
    saveCore_(core);
    return pollView_(core, email);
  });
}

/** 数秒おきに呼ぶ：いまのステップ・開示・自分の担当 */
function poll(sessionId) {
  const email = assertAllowed_();
  const core = loadCore_(checkId_(sessionId));
  if (!core) throw new Error('SESSION_CLOSED');
  return pollView_(core, email);
}

/** 自分の入力（再読み込みしたときの復元用） */
function getMine(sessionId) {
  const email = assertAllowed_();
  const core = mustCore_(sessionId);
  const me = mustMe_(core, email);
  return loadP_(core.id, me.pid);
}

/**
 * 自分の入力を保存する。いまのステップで書けるものだけ受け付ける
 * patch: { self:[id×3] } | { peer:{target, ids} } | { guess:[...] } | { selfCopy:{type,text} }
 *      | { copy:{target,type,text} } | { status:{copyId, value:'approved'|'rejected'|''} } | { final:copyId|'' } | { memo }
 */
function saveMine(sessionId, patch) {
  const email = assertAllowed_();
  patch = patch || {};
  // 自分の行（P_回ID_参加者ID）だけを書くのでロックは取らない（15人が同時にカードを押すため）。同じ人の保存は画面が1つずつ送る
  return (() => {
    const core = loadCore_(checkId_(sessionId));
    if (!core) throw new Error('SESSION_CLOSED');
    if (core.closed) {
      // 終わったあとは、メモだけ「結果」に書ける
      if (!('memo' in patch)) throw new Error('SESSION_CLOSED');
      updateMemoAfterClose_(core.id, email, cleanText_(patch.memo, LIMITS.memo, true));
      return { ok: true };
    }
    const me = mustMe_(core, email);
    const p = loadP_(core.id, me.pid);
    const step = core.step;
    const cardIds = activeCardIds_();
    const before = !core.revealed;
    const ids = v => {
      const a = uniqueInts_(v);
      if (a.length > PICK || a.some(id => cardIds.indexOf(id) === -1)) throw new Error('BAD_REQUEST');
      return a;
    };

    if ('self' in patch) {
      if (!(step >= 2 && step <= 4 && before)) throw new Error('STEP_CLOSED');
      p.self = ids(patch.self);
    }
    if ('guess' in patch) {
      if (!(step >= 2 && step <= 4 && before)) throw new Error('STEP_CLOSED');
      p.guess = ids(patch.guess);
    }
    if ('peer' in patch) {
      if (!(step >= 3 && step <= 4 && before)) throw new Error('STEP_CLOSED');
      const t = String((patch.peer || {}).target || '');
      if ((core.assign[me.pid] || []).indexOf(t) === -1) throw new Error('BAD_REQUEST');
      p.peer[t] = ids(patch.peer.ids);
    }
    if ('selfCopy' in patch) {
      if (!(step >= 6 && step <= 7)) throw new Error('STEP_CLOSED');
      p.selfCopy = { type: copyType_(patch.selfCopy.type), text: cleanText_(patch.selfCopy.text, LIMITS.copy) };
    }
    if ('copy' in patch) {
      if (!(step >= 6 && step <= 7)) throw new Error('STEP_CLOSED');
      const c = patch.copy || {};
      const t = String(c.target || '');
      if ((core.copyAssign[me.pid] || []).indexOf(t) === -1) throw new Error('BAD_REQUEST');
      const old = p.copies[t] || {};
      // コピーのIDは書いた人とは結びつかない乱数（受け取った人に、書いた人の参加者IDを見せない）
      p.copies[t] = { id: old.id || newId_(12), type: copyType_(c.type), text: cleanText_(c.text, LIMITS.copy) };
    }
    if ('status' in patch) {
      if (!(step >= 6 && step <= 7)) throw new Error('STEP_CLOSED');
      const s = patch.status || {};
      const copyId = String(s.copyId || '');
      if (!receivedFor_(core, me.pid).some(c => c.id === copyId)) throw new Error('BAD_REQUEST');
      const v = String(s.value || '');
      if (['approved', 'rejected', ''].indexOf(v) === -1) throw new Error('BAD_REQUEST');
      if (v) p.status[copyId] = v; else delete p.status[copyId];
      if (v !== 'approved' && p.final === copyId) p.final = '';
    }
    if ('final' in patch) {
      if (!(step >= 6 && step <= 8)) throw new Error('STEP_CLOSED');
      const f = String(patch.final || '');
      if (f && p.status[f] !== 'approved') throw new Error('BAD_REQUEST');
      p.final = f;
    }
    if ('memo' in patch) {
      if (step < 8) throw new Error('STEP_CLOSED');
      p.memo = cleanText_(patch.memo, LIMITS.memo, true);
    }
    saveP_(core.id, me.pid, p);
    return { ok: true };
  })();
}

/** 一斉開示のあと：自分のギャップマップ（開示の前は返さない） */
function getMyMap(sessionId) {
  const email = assertAllowed_();
  const core = mustCore_(sessionId);
  if (!core.revealed) throw new Error('NOT_REVEALED');
  const me = mustMe_(core, email);
  return mapFor_(core, me.pid);
}

/** 自分に届いたコピー（書いた人は伏せる）。ステップ6から */
function getReceived(sessionId) {
  const email = assertAllowed_();
  const core = mustCore_(sessionId);
  if (core.step < 6) throw new Error('STEP_CLOSED');
  const me = mustMe_(core, email);
  const p = loadP_(core.id, me.pid);
  return receivedFor_(core, me.pid).map(c => ({ id: c.id, type: c.type, text: c.text, status: p.status[c.id] || '' }));
}

/** 1on1シート（ワーク中） */
function getMySheet(sessionId) {
  const email = assertAllowed_();
  const core = mustCore_(sessionId);
  if (!core.revealed) throw new Error('NOT_REVEALED');
  const me = mustMe_(core, email);
  return sheetFor_(core, me);
}

/** これまでの結果（シート「結果」から自分の行だけ） */
function getMyHistory() {
  const email = assertAllowed_();
  return myHistoryRows_(email).map(o => {
    const t = k => String(o[k] == null ? '' : o[k]).replace(/^'/, '');
    const list = k => t(k) ? t(k).split(' / ') : [];
    const votes = {};
    list('votes').forEach(x => { const m = x.match(/^(.*)：(\d+)$/); if (m) votes[m[1]] = Number(m[2]); });
    const withN = k => list(k).map(title => ({ title: title, n: votes[title] || 0 }));
    return {
      sessionId: t('session_id'), sessionName: t('session_name'), closedAt: t('closed_at'), name: t('name'),
      voters: Number(o.voters) || 0, assigned: Number(o.assigned) || 0,
      selfTitles: list('self_titles'), unaware: withN('unaware_titles'), matched: withN('matched_titles'),
      uncommunicated: list('uncommunicated_titles'), guessHits: list('guess_hits'),
      selfCopy: { type: t('self_copy_type'), text: t('self_copy') },
      finalCopy: { type: t('final_copy_type'), text: t('final_copy') },
      memo: t('memo'), closed: true
    };
  }).reverse();
}

/* ==========================================================================
   進行役が呼ぶ関数（yuyama@aoaoi.jp だけ）
   ========================================================================== */

function hostCreate(name) {
  assertHost_();
  name = cleanText_(name, LIMITS.sessionName) || '他己分析ワーク';
  return withLock_(() => {
    if (openSessions_().length >= LIMITS.openSessions) throw new Error('TOO_MANY_OPEN');
    const core = {
      id: newId_(8), name: name, createdAt: Date.now(), step: 1, stepAt: Date.now(),
      revealed: false, revealAt: 0, closed: false, assigned: false,
      participants: [], assign: {}, copyAssign: {}
    };
    saveCore_(core);
    const list = openSessions_();
    list.push({ id: core.id, name: core.name });
    props_().setProperty('OPEN_SESSIONS', JSON.stringify(list.map(s => ({ id: s.id, name: s.name }))));
    return hostView_(core);
  });
}

function hostList() {
  assertHost_();
  return openSessions_().map(s => ({ id: s.id, name: s.name, step: s.step, count: s.count }));
}

/** 進行役の画面：参加者ごとの進み具合（何を選んだかは返さない） */
function hostState(sessionId) {
  assertHost_();
  return hostView_(mustCore_(sessionId));
}

/** ステップを動かす。3に入るとき、割り当てをする */
function hostSetStep(sessionId, step) {
  assertHost_();
  step = Math.floor(Number(step));
  if (!(step >= 1 && step <= STEP_MAX)) throw new Error('BAD_REQUEST');
  return withLock_(() => {
    const core = mustCore_(sessionId);
    if (core.closed) throw new Error('SESSION_CLOSED');
    if (step >= 3 && !core.assigned) {
      if (core.participants.length < 2) throw new Error('TOO_FEW');
      assign_(core);
    }
    if (step >= 6 && !core.revealed) throw new Error('REVEAL_FIRST');
    core.step = step;
    core.stepAt = Date.now();
    saveCore_(core);
    return hostView_(core);
  });
}

/** 割り当てをやり直す（ステップ3のあいだだけ。他の人へのカード選びは消える） */
function hostReassign(sessionId) {
  assertHost_();
  return withLock_(() => {
    const core = mustCore_(sessionId);
    if (core.step !== 3 || core.revealed) throw new Error('STEP_CLOSED');
    core.participants.forEach(x => {
      x.late = false;
      const p = loadP_(core.id, x.pid);
      p.peer = {};
      saveP_(core.id, x.pid, p);
    });
    assign_(core);
    saveCore_(core);
    return hostView_(core);
  });
}

/** 一斉開示（ステップ5で押す） */
function hostReveal(sessionId) {
  assertHost_();
  return withLock_(() => {
    const core = mustCore_(sessionId);
    if (core.step !== 5) throw new Error('STEP_CLOSED');
    if (!core.revealed) {
      core.revealed = true;
      core.revealAt = Date.now();
      saveCore_(core);
    }
    return hostView_(core);
  });
}

/** クイズ：承認されたコピーを1人1つ（最終に選んだもの、なければ最初に承認したもの）。順番はばらばら */
function hostQuiz(sessionId) {
  assertHost_();
  const core = mustCore_(sessionId);
  if (core.step < 6) throw new Error('STEP_CLOSED');
  const all = loadAllP_(core);
  const items = [];
  core.participants.forEach(x => {
    const p = all[x.pid];
    const approved = receivedFor_(core, x.pid, all).filter(c => p.status[c.id] === 'approved');
    if (!approved.length) return;
    const pick = approved.filter(c => c.id === p.final)[0] || approved[0];
    items.push({ name: x.name, type: pick.type, text: pick.text });
  });
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = items[i]; items[i] = items[j]; items[j] = tmp;
  }
  return items;
}

/** ワークを終える：本人ごとの集計を「結果」に書き、ワーク中のデータ（誰が誰に付けたか）を消す */
function hostClose(sessionId) {
  assertHost_();
  return withLock_(() => {
    const core = mustCore_(sessionId);
    if (core.closed) return { ok: true };
    const now = new Date();
    const all = loadAllP_(core);
    const rows = core.participants.map(x => {
      const s = sheetFor_(core, x, all);
      const received = receivedFor_(core, x.pid, all);
      const st = all[x.pid].status;
      const titles = a => a.map(o => (typeof o === 'string' ? o : o.title)).join(' / ');
      const votes = s.unaware.concat(s.matched).map(o => o.title + '：' + o.n).join(' / ');
      return [now, core.id, core.name, x.email, x.name, x.late ? 'TRUE' : 'FALSE',
        titles(s.selfTitles), titles(s.guessTitles), s.voters, s.assigned, votes,
        titles(s.unaware), titles(s.matched), titles(s.uncommunicated), titles(s.guessHits),
        s.selfCopy.type, s.selfCopy.text, s.finalCopy.type, s.finalCopy.text,
        received.filter(c => st[c.id] === 'approved').length, received.filter(c => st[c.id] === 'rejected').length,
        s.memo].map(cleanCell_);
    });
    const sh = sheet_(SHEETS.result);
    if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
    sheet_(SHEETS.session).appendRow([core.id, cleanCell_(core.name), new Date(core.createdAt), now, core.participants.length]);

    // ワーク中のデータを消す。回は「終わった」印と名前だけ残す（開いている画面に終わったと知らせるため）
    core.participants.forEach(x => props_().deleteProperty(pKey_(core.id, x.pid)));
    const closed = { id: core.id, name: core.name, closed: true, step: STEP_MAX, stepAt: Date.now(), revealed: true, participants: [], assign: {}, copyAssign: {} };
    saveCore_(closed);
    props_().setProperty('OPEN_SESSIONS', JSON.stringify(openSessions_().filter(s => s.id !== core.id).map(s => ({ id: s.id, name: s.name }))));
    return { ok: true, count: rows.length };
  });
}

/* ==========================================================================
   セットアップ（エディタで実行）
   ========================================================================== */
function setupSheets() {
  const props = props_();
  let ss = null;
  const id = props.getProperty(PROP_SPREADSHEET_ID);
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create(SPREADSHEET_NAME);
    props.setProperty(PROP_SPREADSHEET_ID, ss.getId());
  }
  Object.keys(SHEETS).forEach(k => {
    const name = SHEETS[k];
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, HEADERS[k].length).setValues([HEADERS[k]]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
  });
  const card = ss.getSheetByName(SHEETS.card);
  if (card.getLastRow() === 1) card.getRange(2, 1, SEED_CARDS.length, SEED_CARD_HEADERS.length).setValues(SEED_CARDS);
  const first = ss.getSheetByName('シート1');
  if (first && ss.getSheets().length > 1) ss.deleteSheet(first);
  Logger.log('シート：' + ss.getUrl());
  return ss.getUrl();
}

/* ==========================================================================
   中身
   ========================================================================== */

function pollView_(core, email) {
  const me = findByEmail_(core, email);
  const byPid = {};
  core.participants.forEach(x => { byPid[x.pid] = x; });
  const people = a => (a || []).filter(pid => byPid[pid]).map(pid => ({ pid: pid, name: byPid[pid].name }));
  return {
    sessionId: core.id, name: core.name, step: core.step, stepAt: core.stepAt, now: Date.now(),
    revealed: !!core.revealed, revealAt: core.revealAt || 0, closed: !!core.closed, count: core.participants.length,
    me: me ? { pid: me.pid, name: me.name, late: !!me.late, targets: people(core.assign[me.pid]), copyTargets: people(core.copyAssign[me.pid]) } : null
  };
}

function hostView_(core) {
  const all = core.closed ? {} : loadAllP_(core);
  const rows = core.participants.map(x => {
    const p = all[x.pid] || emptyP_();
    const targets = core.assign[x.pid] || [];
    const copyTargets = core.copyAssign[x.pid] || [];
    const received = core.closed ? [] : receivedFor_(core, x.pid, all);
    return {
      name: x.name, late: !!x.late,
      self: p.self.length === PICK,
      peerDone: targets.filter(t => (p.peer[t] || []).length === PICK).length, peerTotal: targets.length,
      guess: p.guess.length === PICK,
      selfCopy: !!p.selfCopy.text,
      copyDone: copyTargets.filter(t => p.copies[t] && p.copies[t].text).length, copyTotal: copyTargets.length,
      received: received.length,
      decided: received.filter(c => p.status[c.id]).length,
      approved: received.filter(c => p.status[c.id] === 'approved').length,
      final: !!p.final
    };
  });
  return { id: core.id, name: core.name, step: core.step, stepAt: core.stepAt, now: Date.now(), revealed: !!core.revealed, closed: !!core.closed, assigned: !!core.assigned, rows: rows };
}

/** 割り当て：参加者を混ぜて輪に並べ、後ろの4人（人数が少なければ全員）を担当にする。コピーはそのうち最初の2人 */
function assign_(core) {
  const pids = core.participants.map(x => x.pid);
  for (let i = pids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = pids[i]; pids[i] = pids[j]; pids[j] = tmp;
  }
  const n = pids.length;
  const k = Math.min(PEERS_PER_PERSON, n - 1);
  const kc = Math.min(COPIES_PER_PERSON, k);
  core.assign = {};
  core.copyAssign = {};
  pids.forEach((pid, i) => {
    const t = [];
    for (let d = 1; d <= k; d++) t.push(pids[(i + d) % n]);
    core.assign[pid] = t;
    core.copyAssign[pid] = t.slice(0, kc);
  });
  core.assigned = true;
}

/** pid さんに届いたコピー（書いた人は返さない） */
function receivedFor_(core, pid, all) {
  all = all || loadAllP_(core);
  const out = [];
  core.participants.forEach(x => {
    if ((core.copyAssign[x.pid] || []).indexOf(pid) === -1) return;
    const c = (all[x.pid] || emptyP_()).copies[pid];
    if (c && c.text) out.push({ id: c.id, type: c.type, text: c.text });
  });
  return out;
}

/** ギャップマップ：votes はカードごとに選んだ人数。選んでくれた人数（voters）と担当の人数（assigned） */
function mapFor_(core, pid, all) {
  all = all || loadAllP_(core);
  const p = all[pid] || emptyP_();
  const votes = {};
  let voters = 0, assigned = 0;
  core.participants.forEach(x => {
    if ((core.assign[x.pid] || []).indexOf(pid) === -1) return;
    assigned++;
    const ids = ((all[x.pid] || emptyP_()).peer[pid]) || [];
    if (ids.length) voters++;
    ids.forEach(id => { votes[id] = (votes[id] || 0) + 1; });
  });
  return { self: p.self, guess: p.guess, votes: votes, voters: voters, assigned: assigned };
}

/** 1on1シートの中身（カードは名前で持つ。あとから「結果」で見るときと同じ形） */
function sheetFor_(core, me, all) {
  all = all || loadAllP_(core);
  const cards = {};
  readCards_().cards.forEach(c => { cards[c.id] = c; });
  const title = id => (cards[id] ? cards[id].title : 'カード' + id);
  const m = mapFor_(core, me.pid, all);
  const p = all[me.pid] || emptyP_();
  const ids = Object.keys(m.votes).map(Number).sort((a, b) => m.votes[b] - m.votes[a]);
  const received = receivedFor_(core, me.pid, all);
  const fin = received.filter(c => c.id === p.final && p.status[c.id] === 'approved')[0];
  return {
    sessionId: core.id, sessionName: core.name, name: me.name, voters: m.voters, assigned: m.assigned,
    selfTitles: m.self.map(title), guessTitles: m.guess.map(title),
    unaware: ids.filter(id => m.self.indexOf(id) === -1).map(id => ({ title: title(id), n: m.votes[id] })),
    matched: ids.filter(id => m.self.indexOf(id) !== -1).map(id => ({ title: title(id), n: m.votes[id] })),
    uncommunicated: m.self.filter(id => !m.votes[id]).map(title),
    guessHits: m.guess.filter(id => m.votes[id]).map(title),
    selfCopy: { type: p.selfCopy.type || '', text: p.selfCopy.text || '' },
    finalCopy: fin ? { type: fin.type, text: fin.text } : { type: '', text: '' },
    memo: p.memo || '', closed: !!core.closed
  };
}

function myHistoryRows_(email) {
  const sh = sheet_(SHEETS.result);
  if (sh.getLastRow() < 2) return [];
  const values = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
  const h = values[0].map(x => String(x).trim());
  const cE = h.indexOf('email');
  const out = [];
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][cE]).trim().toLowerCase() !== email) continue;
    const o = { _row: i + 1 };
    h.forEach((k, j) => { o[k] = values[i][j] instanceof Date ? Utilities.formatDate(values[i][j], 'Asia/Tokyo', 'yyyy-MM-dd') : values[i][j]; });
    out.push(o);
  }
  return out;
}

function updateMemoAfterClose_(sessionId, email, memo) {
  const rows = myHistoryRows_(email).filter(o => String(o.session_id) === sessionId);
  if (!rows.length) throw new Error('NOT_FOUND');
  const sh = sheet_(SHEETS.result);
  const h = headers_(sh);
  sh.getRange(rows[rows.length - 1]._row, h.indexOf('memo') + 1).setValue(cleanCell_(memo));
}

/* ---------- 保存（スクリプト プロパティ） ---------- */

function props_() { return PropertiesService.getScriptProperties(); }
function coreKey_(sid) { return 'S_' + sid; }
function pKey_(sid, pid) { return 'P_' + sid + '_' + pid; }

function loadCore_(sid) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get(coreKey_(sid));
  if (hit) return JSON.parse(hit);
  const raw = props_().getProperty(coreKey_(sid));
  if (!raw) return null;
  cache.put(coreKey_(sid), raw, 20);
  return JSON.parse(raw);
}

function saveCore_(core) {
  const raw = JSON.stringify(core);
  props_().setProperty(coreKey_(core.id), raw);
  CacheService.getScriptCache().put(coreKey_(core.id), raw, 20);
}

function mustCore_(sid) {
  const core = loadCore_(checkId_(sid));
  if (!core) throw new Error('SESSION_CLOSED');
  return core;
}

function emptyP_() {
  return { self: [], peer: {}, guess: [], selfCopy: { type: '', text: '' }, copies: {}, status: {}, final: '', memo: '' };
}

function loadP_(sid, pid) {
  const raw = props_().getProperty(pKey_(sid, pid));
  const p = emptyP_();
  if (raw) { const o = JSON.parse(raw); Object.keys(p).forEach(k => { if (o[k] != null) p[k] = o[k]; }); }
  return p;
}

function saveP_(sid, pid, p) {
  props_().setProperty(pKey_(sid, pid), JSON.stringify(p));
}

function loadAllP_(core) {
  const all = props_().getProperties();
  const out = {};
  core.participants.forEach(x => {
    const raw = all[pKey_(core.id, x.pid)];
    const p = emptyP_();
    if (raw) { const o = JSON.parse(raw); Object.keys(p).forEach(k => { if (o[k] != null) p[k] = o[k]; }); }
    out[x.pid] = p;
  });
  return out;
}

function openSessions_() {
  let list = [];
  try { list = JSON.parse(props_().getProperty('OPEN_SESSIONS') || '[]'); } catch (e) { list = []; }
  return list.map(s => {
    const core = loadCore_(s.id);
    return core && !core.closed ? { id: core.id, name: core.name, step: core.step, count: core.participants.length } : null;
  }).filter(Boolean);
}

function findByEmail_(core, email) {
  return core.participants.filter(x => x.email === email)[0] || null;
}

function mustMe_(core, email) {
  const me = findByEmail_(core, email);
  if (!me) throw new Error('NOT_JOINED');
  return me;
}

/* ---------- カード（シート「カード」。60秒だけ覚える） ---------- */

function readCards_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('cards');
  if (hit) return JSON.parse(hit);
  const values = sheet_(SHEETS.card).getDataRange().getValues();
  const h = values[0].map(x => String(x).trim());
  const col = k => h.indexOf(k);
  const cards = [], warnings = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    const id = Number(r[col('id')]);
    if (!id) continue;
    if (!bool_(r[col('is_active')])) continue;
    const title = String(r[col('title')] || '').trim();
    if (!title) { warnings.push((i + 1) + '行目：title が空'); continue; }
    cards.push({ id: id, category: String(r[col('category')] || '').trim(), icon: String(r[col('icon')] || '').trim(), title: title, description: String(r[col('description')] || '').trim() });
  }
  const r = { cards: cards, warnings: warnings };
  cache.put('cards', JSON.stringify(r), 60);
  return r;
}

function activeCardIds_() {
  return readCards_().cards.map(c => c.id);
}

/* ---------- 小さな道具 ---------- */

function checkId_(v) {
  const s = String(v || '');
  if (!RE_ID.test(s)) throw new Error('BAD_REQUEST');
  return s;
}

function copyType_(v) {
  v = String(v || '');
  return COPY_TYPES.indexOf(v) === -1 ? '' : v;
}

function newId_(n) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < n; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

function cleanText_(v, max, multiline) {
  let s = String(v == null ? '' : v);
  s = multiline ? s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ') : s.replace(/[\u0000-\u001f]/g, ' ');
  return s.trim().slice(0, max);
}

function uniqueInts_(v) {
  const out = [];
  (Array.isArray(v) ? v : []).forEach(x => {
    const n = Number(x);
    if (n > 0 && Math.floor(n) === n && out.indexOf(n) === -1) out.push(n);
  });
  return out;
}

function currentEmail_() {
  return String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();
}

function isAllowed_(email) {
  const at = email.lastIndexOf('@');
  if (at < 1) return false;
  return ALLOWED_DOMAINS.indexOf(email.slice(at + 1)) !== -1;
}

function isHost_(email) {
  return HOST_EMAILS.indexOf(email) !== -1;
}

function assertAllowed_() {
  const email = currentEmail_();
  if (!isAllowed_(email)) throw new Error('UNAUTHORIZED');
  return email;
}

function assertHost_() {
  const email = currentEmail_();
  if (!isHost_(email)) throw new Error('UNAUTHORIZED');
  return email;
}

function blockedHtml_(title, body) {
  return '<div style="font-family:\'Hiragino Kaku Gothic ProN\',\'Noto Sans JP\',sans-serif;max-width:420px;margin:15vh auto;padding:24px;text-align:center;color:#12243D">' +
    '<h1 style="font-size:18px">' + title + '</h1><p style="font-size:14px;line-height:1.8">' + body + '</p></div>';
}

function ss_() {
  const id = props_().getProperty(PROP_SPREADSHEET_ID);
  if (!id) throw new Error('NOT_CONFIGURED');
  return SpreadsheetApp.openById(id);
}

function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('SHEET_MISSING:' + name);
  return sh;
}

function headers_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('BUSY');
  try { return fn(); } finally { lock.releaseLock(); }
}

function bool_(v) {
  if (v === true) return true;
  return ['TRUE', '1', 'YES', 'はい', '○', '◯'].indexOf(String(v).trim().toUpperCase()) !== -1;
}

/** 数式として解釈されないように（=,+,-,@ で始まる文字列の先頭に ' を付ける） */
function cleanCell_(v) {
  if (v instanceof Date || typeof v === 'number') return v;
  const s = String(v == null ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim();
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}
