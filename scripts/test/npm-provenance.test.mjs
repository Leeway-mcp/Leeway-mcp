// Offline tests of scripts/npm-provenance.mjs: the provenance check release.yml's registry-checks job uses for a
// leeway-mcp version that npm-publish.yml published with npm trusted publishing (a tarball, so no gitHead).
// One fixture is a real npm provenance document (vitest@3.2.4, published from a tag push), trimmed; the rest are
// statements built here in the same shape. No network.
// Run: node --test scripts/test/npm-provenance.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStatement, provenanceStatement, integrityHex, SLSA_V1, GHA_BUILD_TYPE, HOSTED_RUNNER, WORKFLOW_PATH } from '../npm-provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = 'Leeway-mcp/Leeway-mcp';
const SHA = 'a'.repeat(40);
const V = '1.6.0';
const INTEGRITY = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
const HEX = Buffer.alloc(64, 7).toString('hex');

/** A provenance statement as npm writes it for a GitHub Actions tag push (fields from the real fixture's shape). */
function statement(over = {}) {
  const o = { version: V, repo: `https://github.com/${REPO}`, path: WORKFLOW_PATH, ref: `refs/tags/v${V}`, sha: SHA, event: 'push', builder: HOSTED_RUNNER, sha512: HEX, name: `pkg:npm/leeway-mcp@${V}`, ...over };
  return {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: o.name, digest: { sha512: o.sha512 } }],
    predicateType: SLSA_V1,
    predicate: {
      buildDefinition: {
        buildType: GHA_BUILD_TYPE,
        externalParameters: { workflow: { ref: o.ref, repository: o.repo, path: o.path } },
        internalParameters: { github: { event_name: o.event, repository_id: '1', repository_owner_id: '2' } },
        resolvedDependencies: [{ uri: `git+${o.repo}@${o.ref}`, digest: { gitCommit: o.sha } }],
      },
      runDetails: { builder: { id: o.builder }, metadata: { invocationId: `${o.repo}/actions/runs/1/attempts/1` } },
    },
  };
}
const want = (over = {}) => ({ version: V, integrity: INTEGRITY, repository: REPO, sha: SHA, ...over });
const doc = (st) => ({ attestations: [
  { predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1', bundle: { dsseEnvelope: { payloadType: 'application/vnd.in-toto+json', payload: Buffer.from('{}').toString('base64') } } },
  { predicateType: SLSA_V1, bundle: { dsseEnvelope: { payloadType: 'application/vnd.in-toto+json', payload: Buffer.from(JSON.stringify(st)).toString('base64') } } },
] });

test('a real npm provenance document (vitest@3.2.4, tag push) decodes and passes with its own parameters', () => {
  const fx = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'npm-provenance-vitest-3.2.4.json'), 'utf8'));
  const st = provenanceStatement(fx);
  assert.ok(st, 'statement decoded');
  assert.deepEqual(checkStatement(st, { version: '3.2.4', integrity: fx.integrity, repository: 'vitest-dev/vitest', sha: 'c666d149a4516761bae92ca56ce1336d2fd352c3', workflowPath: '.github/workflows/publish.yml', pkg: 'vitest' }), []);
  // the same document is not a leeway-mcp build of this repository
  assert.ok(checkStatement(st, { version: '3.2.4', integrity: fx.integrity, repository: REPO, sha: 'c666d149a4516761bae92ca56ce1336d2fd352c3' }).length >= 3);
});

test('a statement for this repository, workflow, tag and commit passes; the repository is compared case-insensitively', () => {
  assert.deepEqual(checkStatement(provenanceStatement(doc(statement())), want()), []);
  assert.deepEqual(checkStatement(statement({ repo: 'https://github.com/leeway-mcp/leeway-mcp' }), want()), []);
  assert.deepEqual(checkStatement(statement({ version: '1.6.0-rc.1', ref: 'refs/tags/v1.6.0-rc.1', name: 'pkg:npm/leeway-mcp@1.6.0-rc.1' }), want({ version: '1.6.0-rc.1' })), []);
});

test('anything else fails: another commit, tag, workflow, repository, event, runner, package or digest', () => {
  const cases = {
    commit: statement({ sha: 'b'.repeat(40) }),
    tag: statement({ ref: 'refs/tags/v1.5.9' }),
    branch: statement({ ref: 'refs/heads/main' }),
    workflow: statement({ path: '.github/workflows/release.yml' }),
    repository: statement({ repo: 'https://github.com/someone/Leeway-mcp' }),
    event: statement({ event: 'workflow_dispatch' }),
    runner: statement({ builder: 'https://github.com/actions/runner/self-hosted' }),
    package: statement({ name: `pkg:npm/leeway-mcpx@${V}` }),
    digest: statement({ sha512: 'c'.repeat(128) }),
  };
  for (const [k, st] of Object.entries(cases)) assert.notDeepEqual(checkStatement(st, want()), [], k);
  const two = statement(); two.subject.push({ name: 'pkg:npm/other@1.0.0', digest: { sha512: HEX } });
  assert.notDeepEqual(checkStatement(two, want()), [], 'two subjects');
});

test('repository and owner ids are compared when given (GITHUB_REPOSITORY_ID, GITHUB_REPOSITORY_OWNER_ID)', () => {
  // statement() writes repository_id '1' and repository_owner_id '2'
  assert.deepEqual(checkStatement(statement(), want({ repositoryId: '1', ownerId: '2' })), []);
  assert.deepEqual(checkStatement(statement(), want({ repositoryId: undefined, ownerId: undefined })), []);
  assert.notDeepEqual(checkStatement(statement(), want({ repositoryId: '999' })), [], 'a re-created repository has another id');
  assert.notDeepEqual(checkStatement(statement(), want({ ownerId: '999' })), [], 'another owner account');
});

test('missing inputs fail closed', () => {
  assert.notDeepEqual(checkStatement(null, want()), []);
  assert.notDeepEqual(checkStatement(statement(), want({ sha: undefined })), []);
  assert.notDeepEqual(checkStatement(statement(), want({ repository: undefined })), []);
  assert.notDeepEqual(checkStatement(statement(), want({ integrity: 'sha1-abc' })), []);
  assert.notDeepEqual(checkStatement(statement(), want({ version: 'latest' })), []);
  assert.equal(provenanceStatement({}), null);
  assert.equal(provenanceStatement({ attestations: [{ predicateType: SLSA_V1, bundle: { dsseEnvelope: { payloadType: 'text/plain', payload: '' } } }] }), null);
  const twice = doc(statement()); twice.attestations.push(twice.attestations[1]);
  assert.equal(provenanceStatement(twice), null, 'two SLSA attestations are ambiguous');
});

test('integrityHex reads npm sha512 integrity strings only', () => {
  assert.equal(integrityHex(INTEGRITY), HEX);
  assert.equal(integrityHex('sha1-AAAA'), null);
  assert.equal(integrityHex(undefined), null);
});
