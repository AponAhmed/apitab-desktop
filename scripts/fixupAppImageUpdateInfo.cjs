#!/usr/bin/env node
// build.yml's "Embed AppImage update metadata" step `dd`-patches the
// already-built AppImage's pre-reserved .upd_info section (the one
// AppImageUpdate-compatible tools read — see issue
// AponAhmed/apitab-desktop#14) — but electron-builder already wrote
// dist/latest-linux.yml's sha512 for that same file *before* this script
// ever touches it. electron-updater verifies a downloaded update against
// that hash, so left unpatched, every Linux auto-update would fail
// signature verification against the real (modified) release asset. This
// rewrites that field (and size, unchanged here since the patch only
// overwrites existing reserved bytes, but kept general in case that ever
// stops being true), in place, to describe the file as it's actually
// published.
//
// Plain text patch rather than a YAML library: avoids depending on an
// electron-builder transitive dep (js-yaml) that isn't in this project's
// own package.json, and the file's shape is fixed and simple enough
// (always `- url: <name>` immediately followed by its own sha512/size
// lines, same for the top-level path/sha512 pair) that a couple of
// anchored regexes are both correct and easy to verify by eye.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [, , appImagePath, ymlPath] = process.argv;
if (!appImagePath || !ymlPath) {
  console.error('usage: fixupAppImageUpdateInfo.cjs <appimage-path> <latest-linux.yml-path>');
  process.exit(1);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const buf = fs.readFileSync(appImagePath);
const sha512 = crypto.createHash('sha512').update(buf).digest('base64');
const size = buf.length;
const name = path.basename(appImagePath);
const escapedName = escapeRegExp(name);

let text = fs.readFileSync(ymlPath, 'utf8');
let patched = 0;

const filesSha512Re = new RegExp(`(- url: ${escapedName}\\r?\\n\\s*sha512: )[^\\r\\n]+`);
const filesSizeRe = new RegExp(`(- url: ${escapedName}\\r?\\n\\s*sha512: [^\\r\\n]+\\r?\\n\\s*size: )[^\\r\\n]+`);
const topLevelSha512Re = new RegExp(`(path: ${escapedName}\\r?\\nsha512: )[^\\r\\n]+`);

for (const re of [filesSha512Re, filesSizeRe, topLevelSha512Re]) {
  if (re.test(text)) patched++;
}

text = text
  .replace(filesSha512Re, `$1${sha512}`)
  .replace(filesSizeRe, `$1${size}`)
  .replace(topLevelSha512Re, `$1${sha512}`);

if (patched !== 3) {
  console.error(`Expected to patch 3 fields for ${name} in ${ymlPath}, matched ${patched}. Aborting without writing — check the yml's actual shape.`);
  process.exit(1);
}

fs.writeFileSync(ymlPath, text);
console.log(`${ymlPath}: sha512/size updated for ${name} after update-info embedding (${size} bytes).`);
