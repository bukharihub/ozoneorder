const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const outIndex = path.join(root, 'out', 'index.html');

const buildStatic = spawnSync(process.execPath, [path.join(__dirname, 'build-static.cjs')], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});

if (buildStatic.error) {
  console.error(buildStatic.error);
  process.exit(1);
}

if (buildStatic.status !== 0) {
  process.exit(buildStatic.status || 1);
}

if (!fs.existsSync(outIndex)) {
  console.error('Static export is missing: expected out/index.html. Run "npm run build:static" first.');
  process.exit(1);
}

const builderCli = require.resolve('electron-builder/cli.js');
const packageBuilder = spawnSync(process.execPath, [builderCli, '--win'], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});

if (packageBuilder.error) {
  console.error(packageBuilder.error);
  process.exit(1);
}

process.exit(packageBuilder.status ?? 1);
