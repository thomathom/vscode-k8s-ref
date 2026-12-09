'use strict';
// Minimal glob -> RegExp conversion for exclude patterns (**, *, ?, {a,b}, [abc], [!abc]).
// A pattern also matches everything below a matching folder ("**/vendor" excludes vendor/x.yaml).

function globToRegExp(glob) {
  let re = '', depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { depth++; re += '(?:'; }
    else if (c === '}' && depth) { depth--; re += ')'; }
    else if (c === ',' && depth) re += '|';
    else if (c === '[' && glob.indexOf(']', i + 1) > i + 1) {
      const j = glob.indexOf(']', i + 1);
      re += '[' + glob.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
      i = j;
    } else re += c.replace(/[.+^$()|\\\]{}[]/g, '\\$&');
  }
  return new RegExp('^' + re + '(?:/.*)?$');
}

// patterns: array of globs; returns (relativePath) => boolean
function matcher(patterns) {
  const res = patterns.filter(Boolean).map(p => {
    try { return globToRegExp(p.replace(/^\.\//, '')); } catch { return null; }
  }).filter(Boolean);
  return rel => res.some(r => r.test(rel));
}

module.exports = { globToRegExp, matcher };
