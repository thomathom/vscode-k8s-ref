'use strict';
const vscode = require('vscode');
const { parseAny, canonKind } = require('./parse');
const { matcher } = require('./glob');

const INCLUDE = '**/*.{yaml,yml,md}';
const RELEVANT = /\.(ya?ml|md)$/i;
const MAX_SIZE = 1024 * 1024;     // skip files larger than 1 MiB
const CONCURRENCY = 16;           // parallel file reads during a full index
const DEBOUNCE_MS = 300, MAX_WAIT_MS = 2000;

// ---------------------------------------------------------------------------------------------
// Index: only files that contain at least one definition or reference are kept.
const files = new Map();      // uri string -> {uri, defEntries, refEntries}
const defsByKey = new Map();  // "Kind\0name" -> Set<{k, f, d}>
const refsByKey = new Map();  // "Kind\0name" -> Set<{k, f, r}>
const keyOf = (kind, name) => canonKind(kind) + '\0' + name;

function addEntry(map, e) {
  let set = map.get(e.k);
  if (!set) map.set(e.k, set = new Set());
  set.add(e);
}
function dropEntry(map, e) {
  const set = map.get(e.k);
  if (set && set.delete(e) && set.size === 0) map.delete(e.k);
}
function removeFile(key) {
  const old = files.get(key);
  if (!old) return;
  for (const e of old.defEntries) dropEntry(defsByKey, e);
  for (const e of old.refEntries) dropEntry(refsByKey, e);
  files.delete(key);
}
function putFile(uri, { defs, refs }) {
  const key = uri.toString();
  removeFile(key);
  if (!defs.length && !refs.length) return;
  const f = { uri, defEntries: [], refEntries: [] };
  for (const d of defs) { const e = { k: keyOf(d.kind, d.name), f, d }; f.defEntries.push(e); addEntry(defsByKey, e); }
  for (const r of refs) { const e = { k: keyOf(r.kind, r.name), f, r }; f.refEntries.push(e); addEntry(refsByKey, e); }
  files.set(key, f);
}
function clearIndex() { files.clear(); defsByKey.clear(); refsByKey.clear(); }

// A missing namespace on either side matches any namespace.
const sameNs = (a, b) => !a || !b || a === b;
const findDefs = ref => [...(defsByKey.get(keyOf(ref.kind, ref.name)) || [])]
  .filter(e => sameNs(ref.namespace, e.d.namespace));
const findRefs = def => [...(refsByKey.get(keyOf(def.kind, def.name)) || [])]
  .filter(e => sameNs(e.r.namespace, def.namespace));

// ---------------------------------------------------------------------------------------------
// Parse cache for open documents, keyed by document version.
const parseCache = new Map(); // uri string -> {version, result}
function parsed(doc) {
  const key = doc.uri.toString();
  const c = parseCache.get(key);
  if (c && c.version === doc.version) return c.result;
  const result = parseAny(doc.getText(), doc.uri.path);
  parseCache.set(key, { version: doc.version, result });
  return result;
}
const refAt = (doc, pos) => parsed(doc).refs.find(r =>
  r.line === pos.line && pos.character >= r.col && pos.character <= r.col + r.len);
const defAt = (doc, pos) => parsed(doc).defs.find(d => d.line === pos.line);
const openDoc = key => vscode.workspace.textDocuments.find(d => d.uri.toString() === key);

// ---------------------------------------------------------------------------------------------
// Excludes: k8sRef.exclude + files.exclude, plus templates/ folders of Helm charts.
let isExcludedPath = () => false;
const chartDirs = new Set(); // uri strings of folders that contain a Chart.yaml

function loadExcludes() {
  const own = vscode.workspace.getConfiguration('k8sRef').get('exclude') || [];
  const fx = vscode.workspace.getConfiguration('files').get('exclude') || {};
  isExcludedPath = matcher(own.concat(Object.keys(fx).filter(k => fx[k] === true)));
}
const dirOf = uri => uri.toString().replace(/\/[^/]*$/, '');
const isChartFile = uri => /\/Chart\.ya?ml$/i.test(uri.path);
function inHelmTemplates(uri) {
  const s = uri.toString();
  for (const d of chartDirs) if (s.startsWith(d + '/templates/')) return true;
  return false;
}
const isExcluded = uri =>
  isExcludedPath(vscode.workspace.asRelativePath(uri, false)) || inHelmTemplates(uri);

// ---------------------------------------------------------------------------------------------
// Indexing
let gen = 0;          // incremented by every full index; older runs stop writing
let lastStats = '';

async function indexFile(uri, my = gen) {
  const key = uri.toString();
  if (isExcluded(uri)) { removeFile(key); return; }
  try {
    const doc = openDoc(key);
    let result;
    if (doc) result = parsed(doc);
    else {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_SIZE) { if (my === gen) removeFile(key); return; }
      const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      result = parseAny(text, uri.path);
    }
    if (my === gen) putFile(uri, result);
  } catch {
    if (my === gen) removeFile(key);
  }
}

const yieldLoop = () => new Promise(r => setImmediate(r));

async function indexAll(status) {
  const my = ++gen;
  const t0 = Date.now();
  clearIndex();
  chartDirs.clear();
  status.text = '$(sync~spin) k8s-ref';
  for (const c of await vscode.workspace.findFiles('**/Chart.{yaml,yml}')) chartDirs.add(dirOf(c));
  // `undefined` exclude: VS Code applies files.exclude while searching; own excludes are applied below
  const uris = (await vscode.workspace.findFiles(INCLUDE)).filter(u => !isExcluded(u));
  if (my !== gen) return;
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'k8s-ref: indexing' },
    async progress => {
      let next = 0, done = 0;
      const worker = async () => {
        while (next < uris.length && my === gen) {
          await indexFile(uris[next++], my);
          if (++done % 200 === 0) {
            progress.report({ message: `${done}/${uris.length}` });
            await yieldLoop();
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    });
  if (my !== gen) return;
  lastStats = `${uris.length} files scanned in ${((Date.now() - t0) / 1000).toFixed(1)} s`;
  updateStatus(status);
}

function updateStatus(status) {
  status.text = `$(references) k8s-ref ${files.size}`;
  status.tooltip = `k8s-ref: ${files.size} files with Kubernetes objects or references` +
    (lastStats ? ` (${lastStats})` : '') + '. Click to reindex.';
}

// Debounced, de-duplicated incremental updates (watcher, save, edits, close).
function createScheduler(status) {
  const pending = new Map(); // uri string -> {uri, deleted}
  let timer = null, firstAt = 0, flushing = false;

  async function flush() {
    timer = null;
    if (flushing) { arm(); return; }
    flushing = true;
    const batch = [...pending.values()];
    pending.clear(); firstAt = 0;
    let n = 0;
    for (const { uri, deleted } of batch) {
      if (isChartFile(uri)) {
        if (deleted) chartDirs.delete(dirOf(uri));
        else {
          chartDirs.add(dirOf(uri));
          const prefix = dirOf(uri) + '/templates/';
          for (const k of [...files.keys()]) if (k.startsWith(prefix)) removeFile(k);
        }
      }
      if (deleted) removeFile(uri.toString());
      else await indexFile(uri);
      if (++n % 50 === 0) await yieldLoop();
    }
    flushing = false;
    updateStatus(status);
    if (pending.size) arm();
  }
  function arm() {
    clearTimeout(timer);
    const wait = Math.max(0, Math.min(DEBOUNCE_MS, firstAt + MAX_WAIT_MS - Date.now()));
    timer = setTimeout(flush, wait);
  }
  return function schedule(uri, deleted = false) {
    if (uri.scheme !== 'file' || !RELEVANT.test(uri.path)) return;
    pending.set(uri.toString(), { uri, deleted });
    if (!firstAt) firstAt = Date.now();
    arm();
  };
}

// ---------------------------------------------------------------------------------------------
// UI

// Escape everything that comes from workspace files before it goes into Markdown.
const md = s => String(s).replace(/[\\`*_{}\[\]()#+\-.!|<>~&:]/g, '\\$&');
const rel = uri => vscode.workspace.asRelativePath(uri);
const loc = (uri, line, col = 0, len = 0) =>
  new vscode.Location(uri, new vscode.Range(line, col, line, col + len));

function activate(ctx) {
  const sel = ['yaml', 'helm', 'markdown'].map(language => ({ language, scheme: 'file' }));
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.command = 'k8sRef.reindex';
  status.show();
  ctx.subscriptions.push(status);

  loadExcludes();
  const schedule = createScheduler(status);

  ctx.subscriptions.push(vscode.commands.registerCommand('k8sRef.reindex', () => indexAll(status)));

  ctx.subscriptions.push(vscode.languages.registerDefinitionProvider(sel, {
    provideDefinition(doc, pos) {
      const ref = refAt(doc, pos);
      if (!ref) return;
      return findDefs(ref).map(({ f, d }) => loc(f.uri, d.line));
    }
  }));

  ctx.subscriptions.push(vscode.languages.registerReferenceProvider(sel, {
    provideReferences(doc, pos, context) {
      const target = defAt(doc, pos) || refAt(doc, pos);
      if (!target) return;
      const out = findRefs(target).map(({ f, r }) => loc(f.uri, r.line, r.col, r.len));
      if (context && context.includeDeclaration)
        for (const { f, d } of findDefs(target)) out.push(loc(f.uri, d.line));
      return out;
    }
  }));

  ctx.subscriptions.push(vscode.languages.registerHoverProvider(sel, {
    provideHover(doc, pos) {
      const ref = refAt(doc, pos);
      if (ref) {
        const hits = findDefs(ref);
        // Not trusted: no command links, no HTML. All values are escaped.
        const text = new vscode.MarkdownString(
          `**${md(ref.kind)}** ${md((ref.namespace ? ref.namespace + '/' : '') + ref.name)}\n\n`);
        text.appendMarkdown(hits.length
          ? hits.map(({ f, d }) =>
              `- defined in [${md(rel(f.uri))}:${d.line + 1}](<${f.uri.with({ fragment: `L${d.line + 1}` }).toString()}>)`).join('\n')
          : '- no definition found in workspace');
        return new vscode.Hover(text, new vscode.Range(ref.line, ref.col, ref.line, ref.col + ref.len));
      }
      const def = defAt(doc, pos);
      if (def) {
        const n = findRefs(def).length;
        return new vscode.Hover(new vscode.MarkdownString(
          `**${md(def.kind)}** ${md(def.name)}: ${n} reference(s) in workspace (Shift+F12)`));
      }
    }
  }));

  const w = vscode.workspace.createFileSystemWatcher(INCLUDE);
  w.onDidChange(u => schedule(u)); w.onDidCreate(u => schedule(u));
  w.onDidDelete(u => schedule(u, true));
  ctx.subscriptions.push(w);
  // Saves outside the watcher's reach (files.watcherExclude) are still picked up; duplicates are merged.
  ctx.subscriptions.push(vscode.workspace.onDidSaveTextDocument(d => schedule(d.uri)));
  // Unsaved edits are indexed too (debounced); closing a document reverts to the file on disk.
  ctx.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => schedule(e.document.uri)));
  ctx.subscriptions.push(vscode.workspace.onDidCloseTextDocument(d => {
    parseCache.delete(d.uri.toString());
    schedule(d.uri);
  }));
  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration('k8sRef.exclude') || e.affectsConfiguration('files.exclude')) {
      loadExcludes();
      indexAll(status);
    }
  }));
  ctx.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => indexAll(status)));

  indexAll(status);
}

function deactivate() { gen++; }
module.exports = { activate, deactivate };
