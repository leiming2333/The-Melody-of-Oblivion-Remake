'use strict';

const prefix = 'The-Melody-of-Oblivion-Remake';
// The last column marks targets whose runtime acceptance runs under QEMU user
// mode because GitHub hosts no 32-bit ARM runner. Reports from those targets
// are recorded as emulated, never as native. No target uses it today: an
// AppImage runtime cannot be executed under qemu-user, verified in run
// 39915177005, so linux-armv7l ships without a runtime gate.
const targets = [
  ['windows-x64', 'win32', 'x64', 'windows-2022', 'windows-2022', 'exe'],
  ['windows-ia32', 'win32', 'ia32', 'windows-2022', 'windows-2022', 'exe'],
  ['windows-arm64', 'win32', 'arm64', 'windows-11-arm', 'windows-11-arm', 'exe'],
  ['linux-x64', 'linux', 'x64', 'ubuntu-24.04', 'ubuntu-24.04', 'AppImage'],
  ['linux-arm64', 'linux', 'arm64', 'ubuntu-24.04-arm', 'ubuntu-24.04-arm', 'AppImage'],
  ['linux-armv7l', 'linux', 'armv7l', 'ubuntu-24.04', null, 'AppImage'],
  ['macos-x64', 'darwin', 'x64', 'macos-15-intel', 'macos-15-intel', 'zip'],
  ['macos-arm64', 'darwin', 'arm64', 'macos-15', 'macos-15', 'zip']
].map(([id, platform, arch, runner, smokeRunner, extension, emulatedBy]) => ({
  id, platform, arch, runner, smokeRunner, extension,
  emulatedBy: emulatedBy ?? null,
  emulated: Boolean(emulatedBy),
  artifact: `dist-${id}`,
  filename: `${prefix}-${{ win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[platform]}-${arch}.${extension}`,
  archiveFilename: `${prefix}-${{ win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[platform]}-${arch}.zip`,
  output: `release/build/${id}`
}));

function selectReleaseTargets(input = '') {
  const selection = input.trim();
  if (!selection || selection === 'all') return targets;
  const requested = new Set(selection.split(/[,\s]+/).filter(Boolean));
  if (!requested.size || [...requested].some(id => !targets.some(target => target.id === id))) {
    throw new Error(`Select one or more valid release targets: ${targets.map(target => target.id).join(', ')}`);
  }
  return targets.filter(target => requested.has(target.id));
}

function matrix(smoke = false, selectedTargets = targets) {
  return { include: selectedTargets.filter(target => !smoke || target.smokeRunner).map(target => ({
    ...target, runner: smoke ? target.smokeRunner : target.runner
  })) };
}

if (require.main === module) {
  const smoke = process.argv.includes('--smoke');
  console.log(JSON.stringify(matrix(smoke)));
}

module.exports = { targets, matrix, selectReleaseTargets };
