'use strict';

const { TASK_HANDLER, taskFailure } = require('./task-errors');

// Every renderer -> main IPC channel is declared here. The contract is
// enforced in two places:
//   1. guardIpcContracts() rejects unknown channels, mismatched registration
//      methods and malformed positional arguments at runtime.
//   2. test/ipc-contract.test.js checks that main-process registrations and the
//      preload bridge stay in lockstep with this table.
// Keeping the checks independent prevents a new privileged handler from being
// added without a sender guard (installed by guardIpcMain) and an argument
// shape.
const CHANNEL_CONTRACTS = {};

function channel(name, kind, args = [], options = {}) {
  if (!/^[a-z][a-z0-9-]*:[a-z0-9-]+$/.test(name)) {
    throw new Error(`Invalid IPC channel name: ${name}`);
  }
  if (!['invoke', 'task', 'send'].includes(kind)) {
    throw new Error(`Invalid IPC channel kind: ${name}`);
  }
  if (CHANNEL_CONTRACTS[name]) throw new Error(`Duplicate IPC channel: ${name}`);
  CHANNEL_CONTRACTS[name] = Object.freeze({ name, kind, args: Object.freeze(args), ...options });
}

const text = (options = {}) => Object.freeze({ type: 'string', max: 4096, ...options });
const optionalText = (options = {}) => text({ optional: true, ...options });
const identifier = (options = {}) => text({ max: 256, nonEmpty: true, ...options });
const optionalIdentifier = (options = {}) => identifier({ optional: true, ...options });
const object = (options = {}) => Object.freeze({ type: 'object', ...options });
const optionalObject = (options = {}) => object({ optional: true, ...options });
const boolean = (options = {}) => Object.freeze({ type: 'boolean', ...options });
const integer = (options = {}) => Object.freeze({ type: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER, ...options });
const choice = (values, options = {}) => text({ values: Object.freeze([...values]), ...options });

// Startup, diagnostics, window controls and shell.
channel('startup:when-window-shown', 'invoke');
channel('startup:prepare', 'task');
channel('startup:renderer-ready', 'invoke');
channel('startup:stage', 'send', [choice([
  'renderer-painted', 'settings-loaded', 'accounts-loaded', 'profiles-loaded', 'java-detected', 'core-ready'
])]);
channel('diagnostics:copy-error', 'invoke', [text({ max: 20000, allowEmpty: true })]);
channel('diagnostics:export-report', 'invoke', [text({ max: 20000, allowEmpty: true, optional: true })]);
channel('diagnostics:error', 'send', [text({ max: 20000, allowEmpty: true })]);
channel('shell:open-external', 'invoke', [text({ max: 2048, nonEmpty: true })]);
channel('window:minimize', 'send');
channel('window:close', 'send');

// Settings.
channel('settings:get-state', 'invoke');
channel('settings:update', 'invoke', [object()]);
channel('settings:detect-java', 'invoke', [optionalObject()]);
channel('settings:select-java', 'invoke');

// Accounts. Account ids, profile names and credentials travel as strings; the
// stores/auth services retain ownership of semantic validation.
channel('accounts:get-state', 'invoke');
channel('accounts:microsoft-configuration', 'invoke');
channel('accounts:add-offline', 'invoke', [text({ max: 256, nonEmpty: true }), optionalText({ max: 64 })]);
channel('accounts:begin-microsoft', 'invoke');
channel('accounts:complete-microsoft', 'invoke', [identifier()]);
channel('accounts:copy-microsoft-code', 'invoke', [text({ max: 128, nonEmpty: true })]);
channel('accounts:cancel-microsoft', 'invoke', [optionalIdentifier()]);
channel('accounts:login-littleskin', 'invoke', [text({ max: 256, nonEmpty: true }), text({ max: 1024, allowEmpty: true })]);
channel('accounts:select', 'invoke', [identifier()]);
channel('accounts:set-skin-model', 'invoke', [identifier(), text({ max: 32, nonEmpty: true })]);
channel('accounts:rename', 'invoke', [identifier(), text({ max: 256, nonEmpty: true })]);
channel('accounts:refresh-skin', 'invoke', [identifier()]);
channel('accounts:remove', 'invoke', [identifier()]);
channel('accounts:sign-out', 'invoke', [identifier()]);

// Launcher updater.
channel('updater:get-state', 'task');
channel('updater:check', 'task');
channel('updater:download', 'task');
channel('updater:install', 'task');
channel('updater:cancel', 'task');
channel('updater:recover', 'task', [choice(['keep-current', 'retry', 'rollback'])]);

// Minecraft installation, loader/mod/modpack management and launching.
channel('minecraft:list-versions', 'invoke', [optionalObject()]);
channel('minecraft:list-local-versions', 'invoke');
channel('minecraft:get-java-requirement', 'invoke', [identifier()]);
channel('minecraft:detect-java', 'task', [optionalObject()]);
channel('minecraft:download-java', 'task', [integer({ min: 1, max: 1000 }), optionalObject()]);
channel('minecraft:cancel-java-download', 'invoke');
channel('minecraft:inspect-modpack', 'task', [text({ max: 4096, nonEmpty: true }), optionalObject()]);
channel('minecraft:choose-modpack', 'task', [optionalObject()]);
channel('minecraft:get-modpack-recovery', 'task');
channel('minecraft:install-modpack', 'task', [text({ max: 4096, nonEmpty: true }), optionalObject()]);
channel('minecraft:resume-modpack', 'task', [identifier(), optionalObject()]);
channel('minecraft:select-missing-modpack-file', 'task', [identifier(), object(), optionalObject()]);
channel('minecraft:discard-modpack-session', 'task', [identifier()]);
channel('minecraft:download-version', 'task', [identifier(), optionalObject()]);
channel('minecraft:list-loaders', 'invoke', [optionalObject()]);
channel('minecraft:install-loader', 'task', [optionalObject()]);
channel('minecraft:list-fabric-api-versions', 'task', [identifier(), optionalObject()]);
channel('minecraft:install-fabric-api', 'task', [optionalObject()]);
channel('minecraft:cancel-download', 'invoke', [optionalObject()]);
channel('minecraft:verify-version', 'invoke', [identifier()]);
channel('minecraft:repair-version', 'task', [identifier(), optionalObject()]);
channel('minecraft:delete-version', 'invoke', [identifier(), optionalObject()]);
channel('minecraft:launch-version', 'task', [identifier()]);
channel('minecraft:list-mods', 'invoke', [identifier()]);
channel('minecraft:set-mod-enabled', 'invoke', [identifier(), text({ max: 512, nonEmpty: true }), boolean()]);
channel('minecraft:import-mod-file', 'invoke', [identifier(), text({ max: 4096, nonEmpty: true })]);
channel('minecraft:import-mod', 'invoke', [identifier()]);
channel('minecraft:open-directory', 'invoke', [optionalIdentifier()]);

const IPC_CONTRACTS = Object.freeze(CHANNEL_CONTRACTS);

// Main -> renderer event channels. These are not callable by the renderer and
// therefore are tracked separately from the request contract.
const IPC_RENDERER_EVENTS = Object.freeze([
  'startup:progress',
  'updater:state',
  'updater:show-settings',
  'accounts:microsoft-progress',
  'minecraft:java-download-progress',
  'minecraft:download-progress',
  'minecraft:verify-progress',
  'minecraft:launch-status'
]);

const CONTRACT_ERROR_CODE = 'IPC_CONTRACT_INVALID';
const CONTRACT_INSTALLED = Symbol.for('melody.ipcContractsInstalled');
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function contractError(channel, index, reason) {
  const error = new Error(`IPC 请求参数无效（${channel} 第 ${index + 1} 个参数）`);
  error.code = CONTRACT_ERROR_CODE;
  error.channel = channel;
  error.argumentIndex = index;
  error.reason = reason;
  return error;
}

function validateNested(channel, value, index, spec, state, depth) {
  if (depth > (spec.maxDepth ?? 6)) throw contractError(channel, index, 'object-depth');
  if (++state.nodes > (spec.maxNodes ?? 2000)) throw contractError(channel, index, 'object-size');
  if (typeof value === 'string') {
    if (value.length > (spec.maxNestedString ?? 32768)) throw contractError(channel, index, 'string-length');
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw contractError(channel, index, 'number');
    return;
  }
  if (typeof value === 'boolean' || value == null) return;
  if (typeof value !== 'object') throw contractError(channel, index, 'value');
  if (state.seen.has(value)) throw contractError(channel, index, 'cycle');
  state.seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > (spec.maxArrayLength ?? 500)) throw contractError(channel, index, 'array-length');
    for (const item of value) validateNested(channel, item, index, spec, state, depth + 1);
    return;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw contractError(channel, index, 'object-prototype');
  }
  const keys = Object.keys(value);
  if (keys.length > (spec.maxKeys ?? 500)) throw contractError(channel, index, 'object-keys');
  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) throw contractError(channel, index, 'object-key');
    validateNested(channel, value[key], index, spec, state, depth + 1);
  }
}

function validateArgument(channel, value, index, spec) {
  if (value === undefined) {
    if (spec.optional) return;
    throw contractError(channel, index, 'missing');
  }
  if (value === null) {
    if (spec.nullable) return;
    throw contractError(channel, index, 'null');
  }
  switch (spec.type) {
    case 'string': {
      if (typeof value !== 'string') throw contractError(channel, index, 'type');
      if (value.length > (spec.max ?? 4096)) throw contractError(channel, index, 'string-length');
      if (spec.nonEmpty && value.trim().length === 0) throw contractError(channel, index, 'empty');
      if (spec.values && !spec.values.includes(value)) throw contractError(channel, index, 'value');
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw contractError(channel, index, 'type');
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)
          || value < (spec.min ?? Number.MIN_SAFE_INTEGER) || value > (spec.max ?? Number.MAX_SAFE_INTEGER)) {
        throw contractError(channel, index, 'type');
      }
      return;
    case 'object':
      if (typeof value !== 'object' || Array.isArray(value)) throw contractError(channel, index, 'type');
      validateNested(channel, value, index, spec, { nodes: 0, seen: new Set() }, 0);
      return;
    default:
      throw contractError(channel, index, 'schema');
  }
}

function validateIpcRequest(channel, args, contracts = IPC_CONTRACTS) {
  const entry = contracts[channel];
  if (!entry) {
    const error = new Error(`未登记的 IPC 通道: ${channel}`);
    error.code = 'IPC_CHANNEL_UNREGISTERED';
    error.channel = channel;
    throw error;
  }
  if (!Array.isArray(args)) throw contractError(channel, 0, 'args');
  if (args.length > entry.args.length) throw contractError(channel, entry.args.length, 'extra-argument');
  for (let index = 0; index < entry.args.length; index += 1) {
    validateArgument(channel, args[index], index, entry.args[index]);
  }
  return args;
}

// Installed once, after guardIpcMain(), before any handler registration. It
// refuses to register channels missing from the contract or using the wrong
// surface (invoke vs. fire-and-forget event), and wraps handlers so malformed
// renderer input never reaches service code.
function guardIpcContracts(ipcMain, contracts = IPC_CONTRACTS) {
  if (!ipcMain || typeof ipcMain !== 'object') throw new Error('ipcMain is required');
  if (ipcMain[CONTRACT_INSTALLED]) return ipcMain;
  const invokeMethods = ['handle', 'handleOnce'];
  const eventMethods = ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'];
  const raw = new Map();
  for (const method of [...invokeMethods, ...eventMethods]) {
    if (typeof ipcMain[method] === 'function') raw.set(method, ipcMain[method].bind(ipcMain));
  }
  const contractFor = (channel, method) => {
    const entry = Object.prototype.hasOwnProperty.call(contracts, channel) ? contracts[channel] : null;
    if (!entry) throw new Error(`未登记的 IPC 通道: ${String(channel)}`);
    const invoke = invokeMethods.includes(method);
    if (invoke ? entry.kind === 'send' : entry.kind !== 'send') {
      throw new Error(`IPC 通道注册方式与契约不符: ${String(channel)}`);
    }
    return entry;
  };
  for (const method of invokeMethods) {
    const original = raw.get(method);
    if (!original) continue;
    ipcMain[method] = (channel, handler) => {
      const entry = contractFor(channel, method);
      if (typeof handler !== 'function') return original(channel, handler);
      const wrapped = async function validatedInvoke(event, ...args) {
        try {
          validateIpcRequest(channel, args, contracts);
        } catch (error) {
          if (entry.kind === 'task') return taskFailure(error, { phase: String(channel).split(':').at(-1) });
          throw error;
        }
        return handler.call(this, event, ...args);
      };
      // Preserve the task marker so the outer sender guard (installed by
      // guardIpcMain before this wrapper) keeps returning task envelopes for
      // unauthorized senders as well.
      if (entry.kind === 'task' || handler[TASK_HANDLER]) wrapped[TASK_HANDLER] = true;
      return original(channel, wrapped);
    };
  }
  for (const method of eventMethods) {
    const original = raw.get(method);
    if (!original) continue;
    ipcMain[method] = (channel, handler) => {
      contractFor(channel, method);
      if (typeof handler !== 'function') return original(channel, handler);
      const wrapped = function validatedEvent(event, ...args) {
        try {
          validateIpcRequest(channel, args, contracts);
        } catch {
          // One-way channels have no response path; invalid payloads are
          // dropped synchronously instead of crashing the main process.
          return undefined;
        }
        return handler.call(this, event, ...args);
      };
      return original(channel, wrapped);
    };
  }
  Object.defineProperty(ipcMain, CONTRACT_INSTALLED, { value: true, configurable: false, enumerable: false });
  return ipcMain;
}

module.exports = {
  CONTRACT_ERROR_CODE,
  CONTRACT_INSTALLED,
  IPC_CONTRACTS,
  IPC_RENDERER_EVENTS,
  guardIpcContracts,
  validateIpcRequest
};
