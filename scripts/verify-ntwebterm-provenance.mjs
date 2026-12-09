// Verify that the installed ntwebterm package is the signed release we expect.
//
// `npm audit signatures` does the cryptography: it checks the registry
// signature and the Sigstore provenance bundle of every installed package.
// It does not fail when a package simply has no provenance, and it does not
// know who is supposed to have published ntwebterm. This script adds both:
// ntwebterm must have verified provenance, the certificate that signed it
// must have been issued to the NimbleTerminal/ntwebterm publish workflow on
// main, the statement must agree and name a GitHub-hosted runner, and it must
// cover the exact tarball package-lock.json pins. The embedded copies under
// serve/static are checked against this package by `task assets-check`.
//
// Needs network access to registry.npmjs.org and npm >= 11.12
// (`--include-attestations`).
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const EXPECTED = {
    repository: 'https://github.com/NimbleTerminal/ntwebterm',
    path: '.github/workflows/publish.yml',
    ref: 'refs/heads/main',
    builder: 'https://github.com/actions/runner/github-hosted',
};
// Sigstore issues the signing certificate to the workflow's OIDC identity.
// The statement is written by the publisher, so the certificate is the claim
// to trust; the statement is checked for agreement.
const SIGNER = `URI:${EXPECTED.repository}/${EXPECTED.path}@${EXPECTED.ref}`;
const SLSA = 'https://slsa.dev/provenance/v1';
const root = fileURLToPath(new URL('../', import.meta.url));

const fail = message => {
    console.error(`verify-ntwebterm-provenance: ${message}`);
    process.exit(1);
};

let report;
try {
    report = JSON.parse(execFileSync('npm', [
        'audit', 'signatures', '--json', '--include-attestations',
        // A user or CI npmrc may route the @nimbleterminal scope elsewhere,
        // such as the GitHub Packages mirror. The pin is the npmjs.com
        // tarball, so its signatures must be checked there.
        '--@nimbleterminal:registry=https://registry.npmjs.org',
    ], {
        cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
    }));
} catch (error) {
    // npm exits non-zero when a signature or attestation is invalid or missing.
    fail(`npm audit signatures failed: ${error.stdout || error.message}`);
}
if (report.invalid?.length || report.missing?.length) {
    fail(`invalid or missing signatures: ${JSON.stringify({ invalid: report.invalid, missing: report.missing })}`);
}

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const pinned = lock.packages?.['node_modules/@nimbleterminal/ntwebterm'];
if (!pinned?.integrity?.startsWith('sha512-') || !pinned.resolved?.startsWith('https://registry.npmjs.org/')) {
    fail('package-lock.json must pin @nimbleterminal/ntwebterm to a registry.npmjs.org tarball with a sha512 integrity');
}
const pinnedSha512 = Buffer.from(pinned.integrity.slice('sha512-'.length), 'base64').toString('hex');

if (!Array.isArray(report.verified)) {
    fail('npm did not report attestation details; npm >= 11.12 is required');
}
const entry = report.verified.find(pkg => pkg.name === '@nimbleterminal/ntwebterm' && pkg.version === pinned.version);
if (!entry) fail(`@nimbleterminal/ntwebterm@${pinned.version} has no verified attestation`);
const bundle = (entry.attestationBundles ?? []).find(item => item.predicateType === SLSA);
if (!bundle) fail(`@nimbleterminal/ntwebterm@${pinned.version} has no SLSA provenance attestation`);

const material = bundle.bundle.verificationMaterial ?? {};
const rawCertificate = (material.certificate ?? material.x509CertificateChain?.certificates?.[0])?.rawBytes;
if (!rawCertificate) fail('provenance bundle has no signing certificate');
const signer = new X509Certificate(Buffer.from(rawCertificate, 'base64')).subjectAltName;
if (signer !== SIGNER) fail(`provenance was signed by ${JSON.stringify(signer)}, expected ${JSON.stringify(SIGNER)}`);

const statement = JSON.parse(Buffer.from(bundle.bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow ?? {};
const actual = {
    repository: workflow.repository,
    path: workflow.path,
    ref: workflow.ref,
    builder: statement.predicate?.runDetails?.builder?.id,
};
for (const [key, expected] of Object.entries(EXPECTED)) {
    if (actual[key] !== expected) fail(`provenance ${key} is ${JSON.stringify(actual[key])}, expected ${JSON.stringify(expected)}`);
}
if (!statement.subject?.some(subject => subject.digest?.sha512 === pinnedSha512)) {
    fail('provenance does not cover the tarball pinned in package-lock.json');
}

const commit = statement.predicate.buildDefinition.resolvedDependencies?.[0]?.digest?.gitCommit;
console.log(`ok    @nimbleterminal/ntwebterm@${pinned.version} published by ${EXPECTED.repository.slice('https://github.com/'.length)} ${EXPECTED.path}@${commit ?? 'unknown'}`);
console.log(`      ${report.verified.length} installed packages have verified attestations; all registry signatures verified`);
