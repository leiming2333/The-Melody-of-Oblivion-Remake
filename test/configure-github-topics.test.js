const test = require('node:test');
const assert = require('node:assert/strict');
const { DESIRED_TOPICS, configureTopics } = require('../scripts/configure-github-topics.cjs');

function response(statusCode, body) {
  return { statusCode, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

test('topics dry-run prints current versus desired topics without sending PUT', async () => {
  const calls = [];
  const logs = [];
  const result = await configureTopics({
    repository: 'owner/repo',
    token: undefined,
    apply: false,
    request: async options => {
      calls.push(options);
      return response(200, { names: ['minecraft', 'old-topic'] });
    },
    log: (...parts) => logs.push(parts.join(' '))
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://api.github.com/repos/owner/repo/topics');
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.equal(result.applied, false);
  assert.deepEqual(result.current, ['minecraft', 'old-topic']);
  assert.deepEqual(result.desired, [...DESIRED_TOPICS]);
  assert.ok(result.added.includes('electron'));
  assert.deepEqual(result.removed, ['old-topic']);
  const output = logs.join('\n');
  assert.match(output, /Current topics:.*minecraft.*old-topic/);
  assert.match(output, /Desired topics:.*minecraft-launcher.*neoforge/);
  assert.match(output, /Would add:.*electron/);
  assert.match(output, /Would remove: old-topic/);
  assert.match(output, /Dry run only/);
});

test('topics --apply rejects a missing GITHUB_TOKEN before making requests', async () => {
  let called = false;
  for (const token of [undefined, '', '   ']) {
    await assert.rejects(configureTopics({
      repository: 'owner/repo', token, apply: true,
      request: async () => { called = true; return response(200, { names: [] }); }
    }), /GITHUB_TOKEN is required.*repo admin/);
  }
  assert.equal(called, false);
});

test('topics --apply sends an authenticated PUT replacement with the desired topics', async () => {
  const calls = [];
  const result = await configureTopics({
    repository: 'owner/repo',
    token: 'admin-pat-token',
    apply: true,
    request: async options => {
      calls.push(options);
      if (options.method === 'GET') return response(200, { names: ['minecraft'] });
      return response(200, { names: options.body.names });
    },
    log: () => {}
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].url, 'https://api.github.com/repos/owner/repo/topics');
  assert.equal(calls[1].headers.Authorization, 'Bearer admin-pat-token');
  assert.equal(calls[1].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[1].body, { names: [...DESIRED_TOPICS] });
  assert.equal(result.applied, true);
  assert.deepEqual(result.updated, [...DESIRED_TOPICS]);
  assert.equal(result.current.includes('old-topic'), false);
});

test('topics API failures surface the admin-token requirement', async () => {
  await assert.rejects(configureTopics({
    repository: 'owner/repo', token: 'limited-actions-token', apply: true,
    request: async options => options.method === 'GET'
      ? response(200, { names: [] })
      : response(403, { message: 'Resource not accessible by integration' })
  }), /HTTP 403.*Resource not accessible by integration.*repo admin/);
});
