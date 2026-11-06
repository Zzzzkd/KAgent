'use strict';
// Loaded only by the test child via NODE_OPTIONS. Never included in production builds.
const { app, dialog } = require('electron');
const path = require('node:path');
if (!process.env.KAGENT_E2E_ROOT || !process.env.KAGENT_E2E_WORKSPACE) throw new Error('Missing isolated test paths');
app.setPath('userData', path.join(process.env.KAGENT_E2E_ROOT, 'userData'));
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [process.env.KAGENT_E2E_WORKSPACE] });
