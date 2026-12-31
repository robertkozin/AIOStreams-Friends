// Writes resources/metadata.json for builds that upstream's CI doesn't make
// (the fork's compose builds the image from a git URL, whose context has no
// .git for generateMetadata.cjs to read). Without it the server reports its
// version, commit and build time as "unknown". Leaves an existing file alone.
//
// The commit comes from the GIT_COMMIT build argument when one is given.
const { existsSync, mkdirSync, writeFileSync } = require('fs');
const path = require('path');

const outputPath = path.resolve(__dirname, '../resources/metadata.json');
if (existsSync(outputPath)) {
  console.log('metadata.json exists; leaving it');
  process.exit(0);
}

const { version, description } = require('../package.json');
const commit = (process.env.GIT_COMMIT || '').trim();

const metadata = {
  version,
  description,
  tag: 'unknown',
  channel: 'stable',
  commitHash: commit ? commit.substring(0, 8) : 'unknown',
  buildTime: new Date().toISOString(),
  commitTime: 'unknown',
};

mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, JSON.stringify(metadata, null, 2), 'utf8');
console.log('Version info generated:', metadata);
