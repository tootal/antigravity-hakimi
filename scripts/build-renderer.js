#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src', 'renderer');
const OUT_FILE = path.join(ROOT, 'payload', 'dist', 'meter-renderer.js');

function readUtf8(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function escapeTemplateLiteral(str) {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
}

function replaceOnce(source, placeholder, replacement, label) {
  const idx = source.indexOf(placeholder);
  if (idx === -1) {
    throw new Error(`Missing placeholder ${placeholder} (${label}) in src/renderer/main.js`);
  }
  return source.slice(0, idx) + replacement + source.slice(idx + placeholder.length);
}

function buildRenderer() {
  const pkg = JSON.parse(readUtf8(path.join(ROOT, 'package.json')));
  const meterVersion = String(pkg.version || '1.0.0');

  const styles = readUtf8(path.join(SRC_DIR, 'styles.css'));
  const template = readUtf8(path.join(SRC_DIR, 'template.html'));
  const i18n = readUtf8(path.join(SRC_DIR, 'i18n.js'));
  const colors = readUtf8(path.join(SRC_DIR, 'colors.js'));
  const topbarLayout = readUtf8(path.join(SRC_DIR, 'topbar-layout.js'));
  const dropdown = readUtf8(path.join(SRC_DIR, 'dropdown.js'));
  const modelSwitcher = readUtf8(path.join(SRC_DIR, 'model-switcher.js'));
  const modelQuota = readUtf8(path.join(SRC_DIR, 'model-quota.js'));
  const quotaCycle = readUtf8(path.join(SRC_DIR, 'quota-cycle.js'));
  const accountSwitcher = readUtf8(path.join(SRC_DIR, 'account-switcher.js'));
  const codeBlockRunner = readUtf8(path.join(SRC_DIR, 'code-block-runner.js'));
  const fileContextMenu = readUtf8(path.join(SRC_DIR, 'file-context-menu.js'));
  const modelVisibility = readUtf8(path.join(SRC_DIR, 'model-visibility.js'));
  const conversationActions = readUtf8(path.join(SRC_DIR, 'conversation-actions.js'));
  const sideQuestionUnread = readUtf8(path.join(SRC_DIR, 'side-question-unread.js'));
  const speedPanel = readUtf8(path.join(SRC_DIR, 'speed-panel.js'));
  const settingsPanel = readUtf8(path.join(SRC_DIR, 'settings-panel.js'));
  const heatmap = readUtf8(path.join(SRC_DIR, 'heatmap.js'));
  let main = readUtf8(path.join(SRC_DIR, 'main.js'));

  const stylesAndTemplateSnippet =
    `  shadow.innerHTML = \`<style>\n    ${escapeTemplateLiteral(styles)}\n  </style>\n\n  ${escapeTemplateLiteral(template)}\`;`;

  main = replaceOnce(
    main,
    '(function () {',
    `(function () {\n  const METER_VERSION = ${JSON.stringify(meterVersion)};`,
    'METER_VERSION'
  );
  main = replaceOnce(main, '  /* @INSERT_STYLES_AND_TEMPLATE */', stylesAndTemplateSnippet, 'styles+template');
  main = replaceOnce(main, '  /* @INSERT_I18N_MODULE */', i18n, 'i18n');
  main = replaceOnce(main, '  /* @INSERT_COLORS_MODULE */', colors, 'colors');
  main = replaceOnce(main, '  /* @INSERT_TOPBAR_LAYOUT_MODULE */', topbarLayout, 'topbar-layout');
  main = replaceOnce(main, '  /* @INSERT_DROPDOWN_MODULE */', dropdown, 'dropdown');
  main = replaceOnce(main, '  /* @INSERT_MODEL_SWITCHER_MODULE */', modelSwitcher, 'model-switcher');
  main = replaceOnce(main, '  /* @INSERT_MODEL_QUOTA_MODULE */', modelQuota, 'model-quota');
  main = replaceOnce(main, '  /* @INSERT_QUOTA_CYCLE_MODULE */', quotaCycle, 'quota-cycle');
  main = replaceOnce(main, '  /* @INSERT_ACCOUNT_SWITCHER_MODULE */', accountSwitcher, 'account-switcher');
  main = replaceOnce(main, '  /* @INSERT_CODE_BLOCK_RUNNER_MODULE */', codeBlockRunner, 'code-block-runner');
  main = replaceOnce(main, '  /* @INSERT_FILE_CONTEXT_MENU_MODULE */', fileContextMenu, 'file-context-menu');
  main = replaceOnce(main, '  /* @INSERT_MODEL_VISIBILITY_MODULE */', modelVisibility, 'model-visibility');
  main = replaceOnce(main, '  /* @INSERT_CONVERSATION_ACTIONS_MODULE */', conversationActions, 'conversation-actions');
  main = replaceOnce(main, '  /* @INSERT_SIDE_QUESTION_UNREAD_MODULE */', sideQuestionUnread, 'side-question-unread');
  main = replaceOnce(main, '  /* @INSERT_SPEED_PANEL_MODULE */', speedPanel, 'speed-panel');
  main = replaceOnce(main, '  /* @INSERT_SETTINGS_PANEL_MODULE */', settingsPanel, 'settings-panel');
  main = replaceOnce(main, '  /* @INSERT_HEATMAP_MODULE */', heatmap, 'heatmap');

  new vm.Script(main, { filename: 'payload/dist/meter-renderer.js' });

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, main, 'utf8');
  return { outFile: OUT_FILE, bytes: Buffer.byteLength(main, 'utf8'), version: meterVersion };
}

if (require.main === module) {
  const res = buildRenderer();
  console.log(`Built ${path.relative(ROOT, res.outFile)} (${res.bytes} bytes, v${res.version})`);
}

module.exports = { buildRenderer };
