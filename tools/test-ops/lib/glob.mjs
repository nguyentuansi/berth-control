// Test Ops: suite globs (§5.1). Path-anchored, minimatch-style: "src/**"
// matches everything under src/, "*.json" only top-level JSON files,
// "**/*.py" any Python file, "vite.config.*" and "{a,b}" work.

/** @type {Map<string, RegExp>} */
const cache = new Map();

/** @param {string} glob */
export function globToRegExp(glob) {
  const hit = cache.get(glob);
  if (hit) return hit;
  let g = glob.trim().replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        const slash = g[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end < 0) { re += '\\{'; continue; }
      re += '(?:' + g.slice(i + 1, end).split(',').map((p) => p.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
      i = end;
    } else if (c === '[') {
      const end = g.indexOf(']', i);
      if (end < 0) { re += '\\['; continue; }
      re += '[' + g.slice(i + 1, end).replace(/^!/, '^') + ']';
      i = end;
    } else re += c.replace(/[.+^$()|\\]/g, '\\$&');
  }
  const rx = new RegExp('^' + re + '$');
  cache.set(glob, rx);
  return rx;
}

/** @param {string} file @param {string[]|null|undefined} globs */
export function matchAny(file, globs) {
  if (!globs || !globs.length) return false;
  const f = file.replace(/^\.\//, '');
  return globs.some((g) => globToRegExp(g).test(f));
}
