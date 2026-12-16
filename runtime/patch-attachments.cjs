'use strict';
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(process.argv[2], 'node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js');
const source = fs.readFileSync(file, 'utf8');
// filesDir is created and owned by the OS. The app cannot open ancestors of its sandbox.
// Sync profile, local-dsh and filesDir, without walking into unrelated system directories.
const original = 'await ensureDurableDirectory(home, parse(home).root);';
const replacement = 'await ensureDurableDirectory(home, process.platform === "openharmony" && home === process.env.DSH_HOME ? dirname(dirname(home)) : parse(home).root);';
if (!source.includes(replacement)) {
  if (source.split(original).length !== 2) throw new Error('Unexpected DSH attachment storage implementation');
  fs.writeFileSync(file, source.replace(original, replacement));
}
