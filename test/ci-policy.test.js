const test = require('node:test');
const assert = require('node:assert/strict');
const { scanCiPolicyContent, verifyCiPolicy } = require('../scripts/verify-ci-policy.cjs');

test('repository GitHub Actions follow the pinned action and exact Node policy', () => {
  const { files, violations } = verifyCiPolicy();
  assert.ok(files.length >= 8, `expected workflow and action files, got ${files.length}`);
  assert.ok(files.includes('.github/workflows/build.yml'));
  assert.ok(files.includes('.github/actions/package-smoke/action.yml'));
  assert.deepEqual(violations, []);
});

test('policy scanner accepts local actions, commit-pinned actions and exact Node versions', () => {
  const content = [
    'jobs:',
    '  test:',
    '    steps:',
    '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4',
    "      - uses: 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02'",
    '      - uses: ./.github/actions/setup-toolchain',
    '        with:',
    '          node-version: 26.10.0',
    "          node-version: '26.10.0'",
    '          other-value: 24.x'
  ].join('\n');
  assert.deepEqual(scanCiPolicyContent(content, 'fixture.yml'), []);
});

test('policy scanner rejects floating action tags and floating node versions', () => {
  const content = [
    'steps:',
    '  - uses: actions/checkout@v4',
    "  - uses: 'docker/setup-qemu-action@v3'",
    '  - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # trailing comment survives',
    '    with:',
    '      node-version: 24.x',
    "      node-version: '22.x'",
    '  - uses: ./.github/actions/local-action',
    '  - run: echo "uses: actions/checkout@v4"'
  ].join('\n');
  const violations = scanCiPolicyContent(content, 'fixture.yml');
  assert.equal(violations.length, 4);
  assert.match(violations[0], /fixture\.yml:2: action actions\/checkout must be pinned/);
  assert.match(violations[1], /docker\/setup-qemu-action/);
  assert.match(violations[2], /floating node-version 24\.x/);
  assert.match(violations[3], /floating node-version 22\.x/);
});
