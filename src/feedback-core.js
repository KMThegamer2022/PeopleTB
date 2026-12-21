// Builds a prefilled "new issue" link on the PeopleTB GitHub repo, so a bug report or suggestion
// arrives with the app version and system info already filled in. Kept free of Electron so it can be
// tested with plain node.
const REPO = 'KMThegamer2022/PeopleTB';

const KINDS = {
  bug: {
    label: 'bug',
    title: '[Bug] ',
    body: [
      '**What happened?**', '', '',
      '**What did you expect to happen?**', '', '',
      '**Steps to reproduce (if you know them)**', '1. ', ''
    ]
  },
  idea: {
    label: 'enhancement',
    title: '[Suggestion] ',
    body: [
      '**What would you like PeopleTB to do?**', '', '',
      '**Why would it help?**', '', ''
    ]
  }
};

// info: { version, os, electron, characters }
function feedbackUrl(kind, info = {}) {
  const k = KINDS[kind] || KINDS.bug;
  const sys = [
    '---',
    `- PeopleTB version: ${info.version || 'unknown'}`,
    `- OS: ${info.os || 'unknown'}`,
    `- Electron: ${info.electron || 'unknown'}`
  ];
  if (info.characters) sys.push(`- Characters on taskbar: ${info.characters}`);
  const q = new URLSearchParams({ labels: k.label, title: k.title, body: [...k.body, ...sys].join('\n') });
  return `https://github.com/${REPO}/issues/new?${q}`;
}

module.exports = { feedbackUrl, KINDS, REPO };
