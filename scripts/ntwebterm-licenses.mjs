// Paths in the npm distribution and the original notices for the embedded runtime.
export const runtimeLicenseFiles = Object.entries({
    'LICENSE': '../node_modules/@nimbleterminal/ntwebterm/LICENSE',
    'licenses/ghostty.txt': '../etc/licenses/ghostty.txt',
    'licenses/bidi-js.txt': '../node_modules/bidi-js/LICENSE.txt',
    'licenses/fast-png.txt': '../node_modules/fast-png/LICENSE',
    'licenses/iobuffer.txt': '../node_modules/iobuffer/LICENSE',
    'licenses/pako.txt': '../node_modules/pako/LICENSE',
    'licenses/require-from-string.txt': '../node_modules/require-from-string/license',
}).map(([name, source]) => [name, new URL(source, import.meta.url)]);
