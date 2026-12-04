#!/usr/bin/env node
// Generates Config.js (gitignored) from ../config.json for clasp to push.
// Drops settings Apps Script doesn't use (the service account file).
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'config.json');
const cfg = JSON.parse(fs.readFileSync(src, 'utf8'));
if (cfg.google) delete cfg.google.service_account_file;

const out = path.join(__dirname, 'Config.js');
fs.writeFileSync(out,
  '// Generated from config.json by gen-config.js. Do not edit or commit.\n' +
  'var CONFIG = ' + JSON.stringify(cfg, null, 2) + ';\n',
  {mode: 0o600});
console.log('Wrote ' + out);
