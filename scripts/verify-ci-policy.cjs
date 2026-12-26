'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/i;
const FLOATING_NODE_VERSION = /^\d+\.x$/i;

function stripComment(value) {
  let quote = null;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (quote) {
      if (character === quote && value[index - 1] !== '\\') quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '#' && (index === 0 || /\s/.test(value[index - 1]))) {
      return value.slice(0, index).trim();
    }
  }
  return value.trim();
}

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed[0] === '"' && trimmed.at(-1) === '"')
    || (trimmed[0] === "'" && trimmed.at(-1) === "'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function scanCiPolicyContent(content, filename = '<input>') {
  const violations = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const lineNumber = index + 1;
    const usesMatch = /^\s*(?:-\s+)?uses\s*:\s*(.*)$/.exec(line);
    if (usesMatch) {
      const reference = unquote(stripComment(usesMatch[1]));
      if (!reference) {
        violations.push(`${filename}:${lineNumber}: empty uses reference`);
      } else if (reference.startsWith('./')) {
        // Local composite actions and workflows are versioned by this commit.
      } else {
        const atIndex = reference.lastIndexOf('@');
        const action = atIndex > 0 ? reference.slice(0, atIndex) : reference;
        const revision = atIndex > 0 ? reference.slice(atIndex + 1) : '';
        if (!FULL_COMMIT_SHA.test(revision)) {
          violations.push(`${filename}:${lineNumber}: action ${action} must be pinned to a 40-character commit SHA (found ${reference})`);
        }
      }
      continue;
    }
    const nodeMatch = /^\s*(?:-\s+)?node-version\s*:\s*(.*)$/.exec(line);
    if (nodeMatch) {
      const version = unquote(stripComment(nodeMatch[1]));
      if (FLOATING_NODE_VERSION.test(version)) {
        violations.push(`${filename}:${lineNumber}: floating node-version ${version} must use an exact version`);
      }
    }
  }
  return violations;
}

function listPolicyFiles(root) {
  const files = [];
  const add = file => {
    if (/\.ya?ml$/i.test(file)) files.push(file);
  };
  const workflows = path.join(root, '.github', 'workflows');
  if (fs.existsSync(workflows)) {
    for (const entry of fs.readdirSync(workflows, { withFileTypes: true })) {
      if (entry.isFile()) add(path.join(workflows, entry.name));
    }
  }
  const actionsDirectory = path.join(root, '.github', 'actions');
  const visit = directory => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) add(full);
    }
  };
  visit(actionsDirectory);
  return files.sort();
}

function verifyCiPolicy(root = path.resolve(__dirname, '..')) {
  const files = listPolicyFiles(root);
  if (!files.length) throw new Error('No GitHub Actions workflow or action files found');
  const violations = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    violations.push(...scanCiPolicyContent(fs.readFileSync(file, 'utf8'), relative));
  }
  return { files: files.map(file => path.relative(root, file).split(path.sep).join('/')), violations };
}

if (require.main === module) {
  try {
    const { files, violations } = verifyCiPolicy();
    if (violations.length) {
      for (const violation of violations) console.error(violation);
      console.error(`CI policy failed with ${violations.length} violation(s).`);
      process.exitCode = 1;
    } else {
      console.log(`CI policy verified ${files.length} workflow/action file(s): all actions use full commit SHAs and Node versions are exact.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { FULL_COMMIT_SHA, scanCiPolicyContent, listPolicyFiles, verifyCiPolicy };
