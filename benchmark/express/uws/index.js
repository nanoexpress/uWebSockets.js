'use strict';

// ultimate-express and hyper-express depend on uWebSockets.js from GitHub, with prebuilt binaries:
// package.json overrides that dependency with this folder, so they run on the build of this checkout
module.exports = require('../../../dist/index.js');
