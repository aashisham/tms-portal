// Copies pinned third-party browser files into public/ so the portal loads nothing from CDNs.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const nm = (p) => path.join(root, 'node_modules', p);
const out = (p) => path.join(root, 'public', p);
fs.mkdirSync(out('vendor'), { recursive: true });
fs.mkdirSync(out('fonts'), { recursive: true });
fs.copyFileSync(nm('chart.js/dist/chart.umd.min.js'), out('vendor/chart.umd.min.js'));
fs.copyFileSync(nm('lucide/dist/umd/lucide.min.js'), out('vendor/lucide.min.js'));
for (const [pkg, slug] of [['@fontsource/inter', 'inter'], ['@fontsource/comfortaa', 'comfortaa']]) {
  for (const w of [400, 500, 600, 700]) {
    const f = `${slug}-latin-${w}-normal.woff2`;
    fs.copyFileSync(nm(`${pkg}/files/${f}`), out(`fonts/${f}`));
  }
}
console.log('vendor files copied');
