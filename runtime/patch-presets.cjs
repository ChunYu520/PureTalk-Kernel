'use strict';

// The upstream presets declare per-session plugins separately from the Web Host profile.
const fs = require('node:fs');
const path = require('node:path');

const presets = path.resolve(process.argv[2], 'node_modules/@deepseek-ai/dsh-web-app/presets');
const unsupported = /^(?<row>(?<indent> +)- id: (?:tool-(?:bash|pwsh|fs-search|workflow|executor-ptc)|persistent-shell|workflow-ptc)\r?\n\k<indent>  name:[^\n]*\n)(?:\k<indent>  disabled:[^\n]*\n)?/gm;
for (const file of fs.readdirSync(presets).filter(name => name.endsWith('.yml'))) {
  const target = path.join(presets, file);
  const source = fs.readFileSync(target, 'utf8');
  const updated = source.replace(unsupported, (_match, row, indent) => `${row}${indent}  disabled: true\n`);
  fs.writeFileSync(target, updated);
}
