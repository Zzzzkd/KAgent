'use strict';
const path = require('node:path');

const CASE_IDS = Object.freeze(['S01', 'S02', 'S03', 'S04']);

/** Parse only: importing this helper never reads profiles or launches a provider. */
function parseOptions(argv) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string' || value.includes('\0')))
    throw new Error('usage');
  let profileDirectory, outputRoot, selectedCase;
  let observeProvider = false;
  const seen = new Set();
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument.startsWith('--')) {
      if (!['--case', '--out', '--observe-provider'].includes(argument) || seen.has(argument)) throw new Error('usage');
      seen.add(argument);
      if (argument === '--observe-provider') observeProvider = true;
      else {
        const value = argv[++index];
        if (!value || value.startsWith('--')) throw new Error('usage');
        if (argument === '--case') selectedCase = value;
        else outputRoot = value;
      }
    } else {
      if (profileDirectory !== undefined) throw new Error('usage');
      profileDirectory = argument;
    }
  }
  if (!profileDirectory || !path.isAbsolute(profileDirectory) ||
      outputRoot !== undefined && !path.isAbsolute(outputRoot) ||
      selectedCase !== undefined && !CASE_IDS.includes(selectedCase)) throw new Error('usage');
  return { profileDirectory: path.resolve(profileDirectory),
    ...(outputRoot !== undefined && { outputRoot: path.resolve(outputRoot) }),
    caseIds: selectedCase === undefined ? [...CASE_IDS] : [selectedCase], observeProvider };
}

module.exports = { CASE_IDS, parseOptions };
