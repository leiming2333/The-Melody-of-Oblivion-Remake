// 由版本元数据派生下载任务：依赖库、原生库、资源对象、任务去重与旧版资源落地。
const fs = require('node:fs');
const path = require('node:path');
const { platformName, rulesAllow } = require('./platform-rules');
const { safePath } = require('./installation-files');
const { throwIfAborted } = require('./download-cancellation');

const fsPromises = fs.promises;

function isLibraryAllowed(library) {
  return rulesAllow(library.rules);
}

function mavenPathFromName(name) {
  const [group, artifact, version, classifier] = name.split(':');
  if (!group || !artifact || !version) {
    return undefined;
  }

  const fileName = `${artifact}-${version}${classifier ? `-${classifier}` : ''}.jar`;
  return `${group.replaceAll('.', '/')}/${artifact}/${version}/${fileName}`;
}

function nativeClassifier(library) {
  const template = library.natives?.[platformName()];
  if (!template) {
    return undefined;
  }
  const architecture = process.arch === 'ia32' ? '32' : '64';
  return template.replace('${arch}', architecture);
}

function libraryTasks(metadata, gameDirectory, sourceManager, preferredSourceId) {
  const tasks = [];
  const librariesRoot = safePath(gameDirectory, 'libraries');

  for (const library of metadata.libraries ?? []) {
    if (!isLibraryAllowed(library)) {
      continue;
    }

    let artifact = library.downloads?.artifact;
    if (!artifact) {
      const fallbackPath = mavenPathFromName(library.name);
      if (fallbackPath) {
        const baseUrl = library.url ?? 'https://libraries.minecraft.net/';
        artifact = {
          path: fallbackPath,
          url: new URL(fallbackPath, baseUrl).toString(),
          sha1: library.sha1,
          size: library.size
        };
      }
    }

    if (artifact?.path && artifact.url) {
      tasks.push({
        label: `依赖库 ${library.name}`,
        destination: safePath(librariesRoot, artifact.path),
        urls: sourceManager.getCandidateUrls(
          'library',
          { originalUrl: artifact.url, path: artifact.path },
          preferredSourceId
        ),
        sha1: artifact.sha1,
        size: artifact.size
      });
    }

    const classifierName = nativeClassifier(library);
    let classifier = classifierName ? library.downloads?.classifiers?.[classifierName] : undefined;
    if (classifierName && !classifier) {
      const fallbackPath = mavenPathFromName(`${library.name}:${classifierName}`);
      if (fallbackPath) classifier = { path: fallbackPath,
        url: new URL(fallbackPath, library.url ?? 'https://libraries.minecraft.net/').toString() };
    }
    if (classifier?.path && classifier.url) {
      tasks.push({
        label: `原生库 ${library.name}`,
        destination: safePath(librariesRoot, classifier.path),
        urls: sourceManager.getCandidateUrls(
          'library',
          { originalUrl: classifier.url, path: classifier.path },
          preferredSourceId
        ),
        sha1: classifier.sha1,
        size: classifier.size
      });
    }
  }

  return tasks;
}

function assetTasks(assetIndex, gameDirectory, sourceManager, preferredSourceId) {
  const objectsRoot = safePath(gameDirectory, 'assets', 'objects');
  const tasks = [];

  for (const [logicalName, asset] of Object.entries(assetIndex.objects ?? {})) {
    if (!/^[a-f0-9]{40}$/i.test(asset.hash)) {
      continue;
    }

    tasks.push({
      label: `资源 ${logicalName}`,
      destination: safePath(objectsRoot, asset.hash.slice(0, 2), asset.hash),
      urls: sourceManager.getCandidateUrls('asset', { hash: asset.hash }, preferredSourceId),
      sha1: asset.hash,
      size: asset.size
    });
  }

  return tasks;
}

function deduplicateTasks(tasks) {
  return [...new Map(tasks.map((task) => [task.destination, task])).values()];
}

async function materializeLegacyAssets(assetIndex, assetIndexId, gameDirectory, signal) {
  const targets = [];
  if (assetIndex.virtual) {
    targets.push(safePath(gameDirectory, 'assets', 'virtual', assetIndexId));
  }
  if (assetIndex.map_to_resources) {
    targets.push(safePath(gameDirectory, 'resources'));
  }

  for (const targetRoot of targets) {
    for (const [logicalName, asset] of Object.entries(assetIndex.objects ?? {})) {
      throwIfAborted(signal);
      const source = safePath(
        gameDirectory,
        'assets',
        'objects',
        asset.hash.slice(0, 2),
        asset.hash
      );
      const destination = safePath(targetRoot, logicalName);
      await fsPromises.mkdir(path.dirname(destination), { recursive: true });
      await fsPromises.copyFile(source, destination);
    }
  }
}

module.exports = {
  assetTasks,
  deduplicateTasks,
  isLibraryAllowed,
  libraryTasks,
  mavenPathFromName,
  materializeLegacyAssets,
  nativeClassifier
};
