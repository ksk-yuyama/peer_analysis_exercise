/* ローカル確認用：GASのサービスを最小限まねる（デプロイしない）
 * ブラウザ：データは localStorage（同じブラウザのタブどうしで共有）。タブごとに ?as=メール で別の人になれる
 *   ?as=メール（既定 yuyama@aoaoi.jp）／?reset=1（全部を初期化）／?fail=関数名（その関数を失敗させる）／?delay=ミリ秒
 * node：global.__MOCK_STORE = {} を置いてから読み込み、global.__setUser('a@aoaoi.jp') で人を替える
 */
(function (root) {
  const isNode = typeof window === 'undefined';
  const params = isNode ? new URLSearchParams('') : new URLSearchParams(location.search);
  let AS = params.has('as') ? params.get('as') : 'yuyama@aoaoi.jp';
  root.__setUser = e => { AS = e; };
  const DELAY = Number(params.get('delay') || 200);
  const FAIL = params.get('fail');
  const KEY = 'mock_peer_analysis';
  if (!isNode && params.get('reset')) localStorage.removeItem(KEY);

  const load = () => {
    if (isNode) return root.__MOCK_STORE.data || null;
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
  };
  const store = d => { if (isNode) root.__MOCK_STORE.data = d; else localStorage.setItem(KEY, JSON.stringify(d)); };
  let data = load();
  if (!data) {
    data = {
      sheets: {
        'カード': [SEED_CARD_HEADERS].concat(SEED_CARDS.map(r => r.slice())),
        '回': [HEADERS.session.slice()],
        '結果': [HEADERS.result.slice()]
      },
      props: { SPREADSHEET_ID: 'MOCK' }
    };
    store(data);
  }
  // 別のタブで書かれた分を読むため、毎回読み直す
  const fresh = () => { const d = load(); if (d) data = d; return data; };
  const save = () => store(data);
  root.__mockData = () => fresh();

  function makeSheet(name) {
    const rows = () => fresh().sheets[name];
    const width = () => Math.max(0, ...rows().map(r => r.length));
    const range = (r, c, n, m) => ({
      getValues: () => rows().slice(r - 1, r - 1 + (n || 1)).map(row => { const out = []; for (let i = 0; i < (m || 1); i++) out.push(row[c - 1 + i] === undefined ? '' : row[c - 1 + i]); return out; }),
      setValues: v => { const rs = rows(); v.forEach((row, i) => { const t = rs[r - 1 + i] || (rs[r - 1 + i] = []); row.forEach((x, j) => { t[c - 1 + j] = x instanceof Date ? x.toISOString() : x; }); }); save(); return range(r, c, n, m); },
      setValue: x => { const rs = rows(); const t = rs[r - 1] || (rs[r - 1] = []); t[c - 1] = x instanceof Date ? x.toISOString() : x; save(); },
      setFontWeight() { return this; }
    });
    return {
      getName: () => name,
      getDataRange: () => range(1, 1, rows().length, width()),
      getLastRow: () => rows().length,
      getLastColumn: () => width(),
      getRange: (r, c, n, m) => range(r, c, n, m),
      appendRow: row => { rows().push(row.map(x => (x instanceof Date ? x.toISOString() : x))); save(); },
      setFrozenRows() {}
    };
  }
  const ss = {
    getSheetByName: n => (fresh().sheets[n] ? makeSheet(n) : null),
    insertSheet: n => { data.sheets[n] = []; save(); return makeSheet(n); },
    getUrl: () => 'https://docs.google.com/spreadsheets/d/MOCK/edit'
  };
  root.SpreadsheetApp = { openById: () => ss };
  root.Session = { getActiveUser: () => ({ getEmail: () => AS }) };
  root.PropertiesService = { getScriptProperties: () => ({
    getProperty: k => (fresh().props[k] === undefined ? null : fresh().props[k]),
    setProperty: (k, v) => { fresh().props[k] = String(v); save(); },
    deleteProperty: k => { delete fresh().props[k]; save(); },
    getProperties: () => Object.assign({}, fresh().props)
  }) };
  // キャッシュは使わない扱い（タブをまたいでも、いつもプロパティから読む）
  root.CacheService = { getScriptCache: () => ({ get: () => null, put() {} }) };
  root.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) };
  root.Utilities = { sleep() {}, formatDate: d => d.toISOString().slice(0, 10) };

  if (isNode) return;
  // google.script.run：本物と同じく、Date を含む戻り値は失敗させる
  const hasDate = v => v instanceof Date || (v && typeof v === 'object' && Object.values(v).some(hasDate));
  function runner(succ, fail) {
    return new Proxy({}, { get(_, prop) {
      if (prop === 'withSuccessHandler') return fn => runner(fn, fail);
      if (prop === 'withFailureHandler') return fn => runner(succ, fn);
      return (...args) => setTimeout(() => {
        try {
          if (FAIL === prop) throw new Error('Exception: MOCK_FAIL');
          if (String(prop).endsWith('_')) throw new Error('private function');
          const raw = window[prop](...JSON.parse(JSON.stringify(args)));
          if (hasDate(raw)) throw new Error('戻り値に Date が含まれる（本番では受け渡せない）');
          succ && succ(raw === undefined ? undefined : JSON.parse(JSON.stringify(raw)));
        } catch (e) { fail && fail(new Error('Exception: ' + e.message)); }
      }, DELAY);
    } });
  }
  window.google = { script: { run: runner(null, null) } };
})(typeof window === 'undefined' ? global : window);
