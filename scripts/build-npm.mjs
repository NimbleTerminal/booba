// Package the pinned, prebuilt engine; consumers never need a separate ntwebterm install.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runtimeLicenseFiles } from './ntwebterm-licenses.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = new URL('../dist/', import.meta.url);
const upstream = new URL('../node_modules/@nimbleterminal/ntwebterm/', import.meta.url);
rmSync(dist, { recursive: true, force: true });
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--sourceMap', 'false', '--declarationMap', 'false'], { cwd: root, stdio: 'inherit' });

// Rewrite both runtime and declaration imports. Keep the embedded Go build separate.
for (const name of readdirSync(dist)) {
    if (!name.endsWith('.js') && !name.endsWith('.d.ts')) continue;
    const path = new URL(name, dist);
    const text = readFileSync(path, 'utf8').replace(/(['"])@nimbleterminal\/ntwebterm\1/g, "'./ntwebterm/ntwebterm.js'");
    writeFileSync(path, text);
}
const vendor = new URL('ntwebterm/', dist);
mkdirSync(vendor, { recursive: true });
for (const name of readdirSync(new URL('dist/', upstream))) {
    if (/\.(js|wasm)$/.test(name) || name === 'ntwebterm.d.ts') {
        copyFileSync(new URL(`dist/${name}`, upstream), new URL(name, vendor));
    }
}
const types = new URL('ntwebterm.d.ts', vendor);
writeFileSync(types, '/// <reference types="@webgpu/types" />\n' + readFileSync(types, 'utf8'));
for (const [name, source] of runtimeLicenseFiles) {
    const target = new URL(name, vendor);
    mkdirSync(new URL('.', target), { recursive: true });
    copyFileSync(source, target);
}
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')).packages['node_modules/@nimbleterminal/ntwebterm'];
writeFileSync(new URL('NOTICE.txt', vendor),
    `ntwebterm ${JSON.parse(readFileSync(new URL('package.json', upstream), 'utf8')).version}\n` +
    'Source: https://github.com/NimbleTerminal/ntwebterm\n' +
    `Package: ${lock.resolved}\n` +
    `Integrity: ${lock.integrity}\n` +
    'Runtime copied from the pinned npm release. See LICENSE and licenses/.\n');
