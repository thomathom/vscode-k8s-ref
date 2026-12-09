'use strict';
// Line-based Kubernetes YAML parser (no dependencies).
// Returns definitions (kind + metadata.name) and references per file. References come from
// (a) explicit kind/name pairs, (b) a table of well-known fields (RULES) and
// (c) system:serviceaccount:<ns>:<name> strings.
//
// Known limits: flow-style maps ({a: b}) are not parsed, and Kustomize transformations
// (namePrefix, namespace, patches) are not applied.

function keyInfo(line) {
  // -> {col, key, value, item} or null for blank lines/comments
  const m = /^(\s*)(- +)?([A-Za-z0-9_.\/-]+):(?:\s+(.*?))?\s*$/.exec(line);
  if (!m) {
    if (/^\s*(#|$)/.test(line)) return null;
    const ind = /^(\s*)(- +)?/.exec(line);
    return { col: ind[1].length + (ind[2] ? ind[2].length : 0), key: null, value: null, item: !!ind[2] };
  }
  const col = m[1].length + (m[2] ? m[2].length : 0);
  let v = m[4] === undefined ? '' : m[4].replace(/\s+#.*$/, '');
  v = v.replace(/^['"]|['"]$/g, '');
  return { col, key: m[3], value: v, item: !!m[2] };
}

// Well-known reference fields: [path suffix, referenced kind, namespaced = true, file filter].
// The suffix is matched against the dotted key path (list items are transparent).
const RULES = [
  // core / workloads
  ['serviceAccountName', 'ServiceAccount'], ['serviceAccount', 'ServiceAccount'],
  ['configMapRef.name', 'ConfigMap'], ['configMapKeyRef.name', 'ConfigMap'], ['configMap.name', 'ConfigMap'],
  ['secretRef.name', 'Secret'], ['secretKeyRef.name', 'Secret'], ['secret.secretName', 'Secret'],
  ['secret.name', 'Secret'], ['imagePullSecrets.name', 'Secret'], ['secretName', 'Secret'],
  ['sourceSecret.name', 'Secret'], ['pushSecret.name', 'Secret'], ['pullSecret.name', 'Secret'],
  ['nodePublishSecretRef.name', 'Secret'], ['tls.secretName', 'Secret'],
  ['persistentVolumeClaim.claimName', 'PersistentVolumeClaim'], ['claimName', 'PersistentVolumeClaim'],
  ['volumeName', 'PersistentVolume', false],
  ['storageClassName', 'StorageClass', false],
  ['priorityClassName', 'PriorityClass', false],
  ['runtimeClassName', 'RuntimeClass', false],
  ['ingressClassName', 'IngressClass', false],
  // networking
  ['service.name', 'Service'], ['serviceName', 'Service'], ['backend.serviceName', 'Service'],
  ['backendRefs.name', 'Service'], ['parentRefs.name', 'Gateway'],
  ['gatewayClassName', 'GatewayClass', false],
  // namespaces
  ['metadata.namespace', 'Namespace', false], ['destination.namespace', 'Namespace', false],
  // Argo CD: AppProjects usually live in the Argo CD namespace, not in the Application's one
  ['spec.project', 'AppProject', false], ['spec.template.spec.project', 'AppProject', false],
  ['source.chart', 'Chart', false], ['sources.chart', 'Chart', false],
  // Helm (Chart.yaml / requirements.yaml only)
  ['dependencies.name', 'Chart', false, /(^|\/)(Chart|requirements)\.ya?ml$/i],
];

// OpenShift/Kubernetes aliases that are the same underlying object.
const KIND_ALIAS = { Project: 'Namespace', ProjectRequest: 'Namespace' };
const canonKind = k => KIND_ALIAS[k] || k;

function unquote(v) { return (v || '').replace(/^['"]|['"]$/g, ''); }

const BLOCK_SCALAR = /^[|>][-+0-9]*$/;
const BARE_BLOCK_ITEM = /^(\s*)-\s+[|>][-+0-9]*\s*$/;
const leadingSpaces = l => /^ */.exec(l)[0].length;

// keyInfo for every line; lines inside block scalars (key: | / key: >) become null.
function analyse(lines) {
  const info = lines.map(keyInfo);
  for (let i = 0; i < lines.length; i++) {
    let col = -1;
    if (info[i] && info[i].key && BLOCK_SCALAR.test(info[i].value)) col = info[i].col;
    else { const b = BARE_BLOCK_ITEM.exec(lines[i]); if (b) col = b[1].length; }
    if (col < 0) continue;
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (/^\s*$/.test(lines[j])) { info[j] = null; continue; }
      if (leadingSpaces(lines[j]) <= col) break;
      info[j] = null;
    }
    i = j - 1;
  }
  return info;
}

// Keys of the map that contains line idx, plus the line range [first, end) of that map.
function mapAt(info, idx, start, end) {
  const me = info[idx];
  const col = me.col, keys = {};
  let first = idx, last = idx;
  keys[me.key] = { value: me.value, line: idx };
  if (!me.item) {
    for (let i = idx - 1; i >= start; i--) {
      const k = info[i];
      if (!k) continue;
      if (k.col < col) break;
      if (k.col === col && k.key) {
        if (!(k.key in keys)) keys[k.key] = { value: k.value, line: i };
        first = i;
        if (k.item) break;
      }
    }
  }
  for (let i = idx + 1; i < end; i++) {
    const k = info[i];
    if (!k) continue;
    if (k.col < col) break;
    if (k.col === col && k.item) break; // next list item
    if (k.col === col && k.key && !(k.key in keys)) keys[k.key] = { value: k.value, line: i };
    last = i;
  }
  return { keys, first, end: last + 1 };
}

// Objects = maps that contain both `kind:` and `metadata:` (top-level documents, items of
// kind: List, objects of an OpenShift Template, ...).
function findObjects(info, s, e) {
  const objs = [];
  for (let i = s; i < e; i++) {
    const k = info[i];
    if (!k || k.key !== 'metadata' || k.value) continue;
    const map = mapAt(info, i, s, e);
    if (!map.keys.kind || !map.keys.kind.value) continue;
    let childCol = -1, name = null, ns = null, nameLine = -1;
    for (let j = i + 1; j < e; j++) {
      const c = info[j];
      if (!c) continue;
      if (c.col <= k.col) break;
      if (childCol < 0) childCol = c.col;
      if (c.col !== childCol || c.item || !c.key) continue;
      if (c.key === 'name' && name === null) { name = c.value; nameLine = j; }
      if (c.key === 'namespace' && ns === null) ns = c.value;
    }
    objs.push({ kind: unquote(map.keys.kind.value), name, ns, nameLine, start: map.first, end: map.end });
  }
  return objs;
}

function parseText(text, fileName) {
  const lines = text.split(/\r?\n/);
  const info = analyse(lines);
  const defs = [], refs = [];
  const docs = [];
  let start = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i === lines.length || /^(---|\.\.\.)(\s|$)/.test(lines[i])) {
      docs.push([start, i]); start = i + 1;
    }
  }
  for (const [s, e] of docs) {
    const objs = findObjects(info, s, e);
    const nameLines = new Set();
    for (const o of objs) {
      if (!o.name) continue;
      defs.push({ kind: o.kind, name: o.name, namespace: o.ns, line: o.nameLine });
      nameLines.add(o.nameLine);
    }
    // namespace of the innermost object around line i
    const nsAt = i => {
      let best = null;
      for (const o of objs) if (o.start <= i && i < o.end && (!best || o.start >= best.start)) best = o;
      return best ? best.ns : null;
    };
    const stack = []; // {col, key}
    for (let i = s; i < e; i++) {
      const sa = /system:serviceaccount:([a-z0-9][a-z0-9.-]*):([a-z0-9][a-z0-9.-]*)/.exec(lines[i]);
      if (sa) {
        refs.push({ kind: 'ServiceAccount', name: sa[2], namespace: sa[1], line: i,
          col: sa.index + sa[0].length - sa[2].length, len: sa[2].length });
      }
      const k = info[i];
      if (!k || !k.key) continue;
      while (stack.length && stack[stack.length - 1].col >= k.col) stack.pop();
      const path = stack.map(x => x.key).concat(k.key).join('.');
      stack.push({ col: k.col, key: k.key });
      if (!k.value || nameLines.has(i) || BLOCK_SCALAR.test(k.value)) continue;
      const col = lines[i].indexOf(k.value, lines[i].indexOf(k.key + ':') + k.key.length + 1);
      if (k.key === 'defaultServiceAccount') {
        const p = k.value.split(':');
        const n = p.length > 1 ? p[1] : p[0];
        refs.push({ kind: 'ServiceAccount', name: n, namespace: p.length > 1 ? p[0] : null, line: i,
          col: col + (p.length > 1 ? p[0].length + 1 : 0), len: n.length });
        continue;
      }
      if (k.key === 'name') {
        const sib = mapAt(info, i, s, e).keys;
        if (sib.kind && sib.kind.value) {
          refs.push({ kind: unquote(sib.kind.value), name: k.value,
            namespace: sib.namespace ? sib.namespace.value : null, line: i, col, len: k.value.length });
          continue;
        }
      }
      const dotted = '.' + path;
      for (const [suffix, kind, namespaced = true, fileRe] of RULES) {
        if (fileRe && !(fileName && fileRe.test(fileName))) continue;
        if (!dotted.endsWith('.' + suffix)) continue;
        refs.push({ kind, name: k.value, namespace: namespaced ? nsAt(i) : null, line: i, col, len: k.value.length });
        break;
      }
    }
  }
  if (fileName && /(^|\/)Chart\.ya?ml$/i.test(fileName)) {
    for (let i = 0; i < lines.length; i++) {
      const m = /^name:\s*['"]?([^'"\s#]+)/.exec(lines[i]);
      if (m) { defs.push({ kind: 'Chart', name: m[1], namespace: null, line: i }); break; }
    }
  }
  return { defs, refs };
}

// Markdown: only ```yaml blocks are evaluated. Other lines are blanked, block boundaries
// become document separators (---) so line numbers are preserved.
function yamlFromMarkdown(text) {
  const lines = text.split(/\r?\n/);
  let inYaml = false;
  return lines.map(l => {
    if (/^\s*```/.test(l)) { inYaml = !inYaml && /^\s*```\s*ya?ml\b/i.test(l); return '---'; }
    return inYaml ? l : '';
  }).join('\n');
}

const EMPTY = Object.freeze({ defs: [], refs: [] });

function parseAny(text, fileName) {
  if (/\.(md|markdown)$/i.test(fileName || '')) {
    if (!/```\s*ya?ml/i.test(text)) return EMPTY;
    return parseText(yamlFromMarkdown(text), fileName);
  }
  return parseText(text, fileName);
}

module.exports = { canonKind, parseText, parseAny, yamlFromMarkdown };
