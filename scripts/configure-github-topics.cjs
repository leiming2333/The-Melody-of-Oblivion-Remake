'use strict';

// Configure the public GitHub repository topics.
//
// Dry-run is the default and only prints the current and desired topic sets.
// --apply requires GITHUB_TOKEN from a PAT or GitHub App installation token with
// repository administration / topics write access. The default GITHUB_TOKEN
// provided to GitHub Actions workflows does not have repository admin access
// and cannot update topics.

const https = require('node:https');

const DESIRED_TOPICS = Object.freeze([
  'minecraft',
  'minecraft-launcher',
  'electron',
  'fabric',
  'forge',
  'neoforge',
  'quilt',
  'modpack',
  'launcher'
]);
const DEFAULT_REPOSITORY = 'leiming2333/The-Melody-of-Oblivion-Remake';
const API_BASE = 'https://api.github.com';
const BASE_HEADERS = Object.freeze({
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'melody-configure-github-topics'
});

function validateRepository(repository) {
  if (typeof repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    throw new Error('Repository must be in owner/name form');
  }
  return repository;
}

function httpsRequest({ method = 'GET', url, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null
      ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const request = https.request(url, {
      method,
      headers: {
        ...BASE_HEADERS,
        ...headers,
        ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        statusCode: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: response.headers
      }));
    });
    request.on('error', reject);
    if (payload !== null) request.write(payload);
    request.end();
  });
}

function parseResponseBody(response) {
  if (!response) return {};
  if (typeof response.body === 'object' && response.body !== null) return response.body;
  if (typeof response.body !== 'string' || !response.body.trim()) return {};
  try {
    return JSON.parse(response.body);
  } catch {
    return { message: response.body };
  }
}

function responseError(response, repository) {
  const data = parseResponseBody(response);
  const status = response?.statusCode ?? 0;
  const message = typeof data.message === 'string' ? `: ${data.message}` : '';
  const error = new Error(
    `GitHub topics request for ${repository} failed with HTTP ${status}${message}. `
    + 'Use GITHUB_TOKEN from a PAT or GitHub App installation token with repository admin/topics access; '
    + 'the default Actions GITHUB_TOKEN lacks repo admin.'
  );
  error.statusCode = status;
  return error;
}

function normalizeTopicList(topics) {
  return [...new Set(topics
    .filter(topic => typeof topic === 'string')
    .map(topic => topic.trim().toLowerCase())
    .filter(Boolean))];
}

async function configureTopics({
  repository = process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY,
  desiredTopics = DESIRED_TOPICS,
  apply = false,
  token = process.env.GITHUB_TOKEN,
  request = httpsRequest,
  log = console.log
} = {}) {
  validateRepository(repository);
  const desired = normalizeTopicList(desiredTopics);
  if (!desired.length) throw new Error('At least one desired topic is required');
  const tokenValue = typeof token === 'string' ? token.trim() : '';
  if (apply && !tokenValue) {
    throw new Error('GITHUB_TOKEN is required for --apply; use a PAT or GitHub App installation token with repository admin/topics access (the default Actions GITHUB_TOKEN lacks repo admin)');
  }
  const authHeaders = tokenValue ? { Authorization: `Bearer ${tokenValue}` } : {};
  const currentResponse = await request({
    method: 'GET',
    url: `${API_BASE}/repos/${repository}/topics`,
    headers: { ...BASE_HEADERS, ...authHeaders }
  });
  if (!currentResponse || currentResponse.statusCode < 200 || currentResponse.statusCode >= 300) {
    throw responseError(currentResponse, repository);
  }
  const currentData = parseResponseBody(currentResponse);
  const currentRaw = Array.isArray(currentData) ? currentData : currentData.names;
  if (!Array.isArray(currentRaw)) throw new Error('Unexpected GitHub topics response: missing names array');
  const current = normalizeTopicList(currentRaw);
  const currentSet = new Set(current);
  const desiredSet = new Set(desired);
  const added = desired.filter(topic => !currentSet.has(topic));
  const removed = current.filter(topic => !desiredSet.has(topic)).sort();

  if (!apply) {
    log(`Repository: ${repository}`);
    log(`Current topics: ${current.length ? [...current].sort().join(', ') : '(none)'}`);
    log(`Desired topics: ${desired.join(', ')}`);
    log(`Would add: ${added.length ? added.join(', ') : '(none)'}`);
    log(`Would remove: ${removed.length ? removed.join(', ') : '(none)'}`);
    log('Dry run only. Re-run with --apply and a GITHUB_TOKEN with repo admin access (PAT or GitHub App); the default Actions GITHUB_TOKEN lacks repo admin.');
    return { applied: false, repository, current, desired, added, removed };
  }

  const updateResponse = await request({
    method: 'PUT',
    url: `${API_BASE}/repos/${repository}/topics`,
    headers: { ...BASE_HEADERS, ...authHeaders, 'Content-Type': 'application/json' },
    body: { names: desired }
  });
  if (!updateResponse || updateResponse.statusCode < 200 || updateResponse.statusCode >= 300) {
    throw responseError(updateResponse, repository);
  }
  const updatedData = parseResponseBody(updateResponse);
  const updated = Array.isArray(updatedData.names) ? normalizeTopicList(updatedData.names) : desired;
  log(`Updated topics for ${repository}: ${updated.join(', ')}`);
  return { applied: true, repository, current, desired, updated, added, removed };
}

function parseArguments(argv = process.argv.slice(2)) {
  let apply = false;
  let repository = null;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--apply') apply = true;
    else if (argument === '--dry-run') apply = false;
    else if (argument === '--repo') {
      repository = argv[++index];
      if (!repository) throw new Error('--repo requires owner/name');
    } else if (argument === '--help' || argument === '-h') {
      return { help: true };
    } else {
      throw new Error(`Unsupported argument: ${argument}`);
    }
  }
  return { apply, repository };
}

if (require.main === module) {
  try {
    const options = parseArguments();
    if (options.help) {
      console.log('Usage: node scripts/configure-github-topics.cjs [--dry-run] [--repo owner/name] [--apply]');
      console.log('Dry-run is the default. --apply requires GITHUB_TOKEN with repo admin/topics access (PAT or GitHub App).');
      console.log('The default GitHub Actions GITHUB_TOKEN lacks repository administration access.');
    } else {
      configureTopics({
        repository: options.repository || process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY,
        apply: options.apply
      }).catch(error => { console.error(error.message); process.exitCode = 1; });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  DESIRED_TOPICS, DEFAULT_REPOSITORY, configureTopics, httpsRequest, parseArguments
};
