#!/usr/bin/env node
// Prints the CHANGELOG.md notes for one version (default: package.json's).
// Exits 1 when there is no entry, so a release can't go out without notes.
import { readFileSync } from 'node:fs';

const version = process.argv[2] ?? JSON.parse(readFileSync('package.json', 'utf8')).version;
const lines = readFileSync('CHANGELOG.md', 'utf8').split('\n');
const heading = /^## \[?v?(\d+\.\d+\.\d+[^\]\s]*)\]?/;
const start = lines.findIndex(l => heading.exec(l)?.[1] === version);
if (start === -1) {
  console.error(`CHANGELOG.md has no "## ${version}" entry. Add release notes before publishing.`);
  process.exit(1);
}
let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
if (end === -1) {
  end = lines.length;
}
const notes = lines.slice(start + 1, end).join('\n').trim();
if (notes === '') {
  console.error(`The CHANGELOG.md entry for ${version} is empty.`);
  process.exit(1);
}
console.log(notes);
