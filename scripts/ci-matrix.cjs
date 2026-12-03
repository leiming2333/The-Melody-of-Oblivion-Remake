'use strict';
const fs = require('node:fs');
const { matrix, selectReleaseTargets } = require('./release-targets.cjs');
const selectedTargets = selectReleaseTargets(process.env.RELEASE_TARGETS);
const build = matrix(false, selectedTargets);
const smoke = matrix(true, selectedTargets);
const hasSmoke = smoke.include.length > 0;
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `build=${JSON.stringify(build)}\nsmoke=${JSON.stringify(smoke)}\nhas_smoke=${hasSmoke}\n`);
} else {
  console.log(JSON.stringify({ build, smoke }));
}
