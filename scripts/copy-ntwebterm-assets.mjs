import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { runtimeLicenseFiles } from './ntwebterm-licenses.mjs';

// The pinned ntwebterm release, installed from npm by `npm ci`.
const source = new URL('../node_modules/@nimbleterminal/ntwebterm/dist/', import.meta.url);
const destination = new URL('../serve/static/ntwebterm/', import.meta.url);
const runtimeFiles = readdirSync(source, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(js|wasm)$/.test(entry.name))
    .map(entry => entry.name);

for (const required of ['ntwebterm.js', 'ghostty-vt.wasm']) {
    if (!runtimeFiles.includes(required)) {
        throw new Error(`Missing prebuilt ntwebterm asset: ${required}`);
    }
}

mkdirSync(destination, { recursive: true });
for (const name of runtimeFiles) {
    copyFileSync(new URL(name, source), new URL(name, destination));
}
const noticeFile = 'THIRD-PARTY-NOTICES.txt';
const notices = runtimeLicenseFiles.map(([name, source]) => {
    // Head each notice with the library's name, not its path in the npm package.
    const title = name === 'LICENSE' ? 'ntwebterm (ghostty-web)' : name.replace(/^licenses\//, '').replace(/\.txt$/, '');
    return [title, '', readFileSync(source, 'utf8').trimEnd()].join('\n');
});
writeFileSync(new URL(noticeFile, destination), notices.join('\n\n') + '\n');

// This directory contains generated copies only. Prune old Vite chunks and
// artifacts from earlier builds that copied the entire upstream distribution.
for (const entry of readdirSync(destination, { withFileTypes: true })) {
    if (entry.isFile() && entry.name !== noticeFile && !runtimeFiles.includes(entry.name)) {
        rmSync(new URL(entry.name, destination));
    }
}

// Retain the 0.11 compatibility paths through the 0.12 namespace migration.
const legacy = new URL('../serve/static/ghostty-web/', import.meta.url);
mkdirSync(legacy, { recursive: true });
for (const entry of readdirSync(legacy, { withFileTypes: true })) {
    if (entry.isFile()) rmSync(new URL(entry.name, legacy));
}
writeFileSync(new URL('ghostty-web.js', legacy), "export * from '../ntwebterm/ntwebterm.js';\n");
copyFileSync(new URL('ghostty-vt.wasm', source), new URL('ghostty-vt.wasm', legacy));
