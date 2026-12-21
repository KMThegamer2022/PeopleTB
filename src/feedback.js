const { app, shell } = require('electron');
const os = require('os');
const { feedbackUrl } = require('./feedback-core');

const OS_NAMES = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

function sendFeedback(kind, characters) {
  const url = feedbackUrl(kind, {
    version: app.getVersion(),
    os: `${OS_NAMES[process.platform] || process.platform} ${os.release()} (${process.arch})`,
    electron: process.versions.electron,
    characters
  });
  shell.openExternal(url).catch(() => {});
}

module.exports = { sendFeedback };
