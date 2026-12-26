const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ErrorLog, redactError } = require('../src/main/error-log');

test('error logs redact credential fields, authorization headers and JWTs', () => {
  const message = redactError('accessToken=secret password: "pass" --refresh-token old Bearer credential eyJabc.abc.xyz');
  for (const secret of ['secret', 'pass"', ' old', 'credential', 'eyJabc']) assert.ok(!message.includes(secret));
});

test('shared redaction covers snake/camel/kebab keys, cookies, signatures, URL userinfo and quoted escapes', () => {
  const samples = [
    ['token=url-secret', ['url-secret']],
    ['accessToken=access-value client_secret=client-app-secret apiKey=api-value', ['access-value', 'client-app-secret', 'api-value']],
    ['Authorization: Basic basic-secret', ['basic-secret']],
    ['Cookie: sid=cookie-value; other=second-cookie', ['cookie-value', 'second-cookie']],
    ['deviceCode=device-value userCode=user-value', ['device-value', 'user-value']],
    ['client_token=client-token-value sessionToken=session-token-value', ['client-token-value', 'session-token-value']],
    ['X-Amz-Signature=signature-value&X-Amz-Credential=credential-value', ['signature-value', 'credential-value']],
    ['password: "escaped\\"tail-value"', ['tail-value']],
    ['https://user:pass-value@example.test/?code=code-value&sig=sig-value&x=kept', ['pass-value', 'code-value', 'sig-value']],
    ['--apiKey api-value --passphrase pass-value', ['api-value', 'pass-value']]
  ];
  for (const [input, secrets] of samples) {
    const output = redactError(input);
    for (const secret of secrets) assert.equal(output.includes(secret), false, `${secret} leaked from ${output}`);
    assert.match(output, /\[REDACTED\]/);
    assert.equal(output.includes('[REDACTED]]'), false, output);
  }
  assert.match(redactError('https://user:pass-value@example.test/?x=kept'), /x=kept/);
});

test('error log is bounded and writes asynchronously', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'melody-error-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const log = new ErrorLog(directory);
  for (let i = 0; i < 55; i++) void log.record('failure ' + i);
  await log.queue;
  const entries = JSON.parse(await fs.readFile(log.filePath, 'utf8'));
  assert.equal(entries.length, 50);
  assert.equal(entries[0].message, 'failure 5');
  assert.deepEqual(await fs.readdir(path.dirname(log.filePath)), ['errors-latest.json'], 'atomic temporary files are removed');
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(log.filePath)).mode & 0o077, 0);
    assert.equal((await fs.stat(path.dirname(log.filePath))).mode & 0o077, 0);
  }
});
