// Side panel showing a directory tree that starts at a local root directory.
// Directory contents come from the listing page Chrome generates for a directory's file:// URL,
// so the extension needs "Allow access to file URLs". A subdirectory is read only when opened.
// Each panel belongs to one tab (tabId in the panel URL) and has its own root and state.

// Text extensions the browser displays instead of downloading. The default extension filter.
const TEXT_EXTS = ['adoc', 'asm', 'bash', 'bat', 'c', 'cfg', 'cjs', 'cmd', 'conf', 'cpp', 'cs', 'css', 'dart', 'diff',
  'dockerfile', 'editorconfig', 'env', 'gitignore', 'go', 'gradle', 'graphql', 'groovy', 'h', 'hpp', 'htm', 'html', 'ini',
  'java', 'js', 'json', 'jsonc', 'jsx', 'kt', 'kts', 'less', 'lock', 'log', 'lrc', 'lua', 'makefile', 'markdown', 'md',
  'mjs', 'nfo', 'patch', 'php', 'pl', 'properties', 'proto', 'ps1', 'psm1', 'py', 'r', 'rb', 'reg', 'rs', 'rst', 'scala',
  'scss', 'sh', 'sql', 'srt', 'svelte', 'swift', 'tex', 'toml', 'tsv', 'tsx', 'txt', 'vtt', 'vue', 'xml', 'yaml', 'yml'];
// Other types the browser displays: images, PDF, audio and video.
const MEDIA_EXTS = ['avif', 'bmp', 'flac', 'gif', 'ico', 'jpeg', 'jpg', 'm4a', 'mkv', 'mp3', 'mp4', 'ogg', 'pdf', 'png',
  'svg', 'wav', 'webm', 'webp'];
const PRESET_EXTS = [...TEXT_EXTS, ...MEDIA_EXTS].sort();
// Types the browser downloads instead of displaying. On Windows, .ts downloads because the
// registry maps it to a video type. Unknown extensions are sniffed: text displays, binary downloads.
const BINARY_EXTS = new Set(['7z', 'apk', 'avi', 'bin', 'bz2', 'class', 'csv', 'dat', 'db', 'dll', 'dmg', 'doc', 'docx',
  'eot', 'epub', 'exe', 'gz', 'ics', 'iso', 'jar', 'lib', 'mov', 'msi', 'o', 'obj', 'odp', 'ods', 'odt', 'otf', 'pdb',
  'ppt', 'pptx', 'psd', 'pyc', 'rar', 'rtf', 'so', 'sqlite', 'tar', 'tgz', 'tif', 'tiff', 'ts', 'ttf', 'vcf', 'wasm',
  'woff', 'woff2', 'xls', 'xlsx', 'xz', 'zip']);

const panelTabId = Number(new URLSearchParams(location.search).get('tabId'));
const stateKey = `tab:${panelTabId}`;

const form = document.getElementById('root-form');
const rootInput = document.getElementById('root-input');
const filterButton = document.getElementById('filter-button');
const filterOnBox = document.getElementById('filter-on');
// Chips live in their own span inside the chip box, so redrawing them does not move the focused input.
const chipListEl = document.getElementById('chip-list');
const extInput = document.getElementById('ext-input');
const presetSelect = document.getElementById('preset');
const resetExtsButton = document.getElementById('reset-exts');
const showBinaryBox = document.getElementById('show-binary');
const refreshButton = document.getElementById('refresh');
const statusEl = document.getElementById('status');
const treeEl = document.getElementById('tree');
const selectDirButton = document.getElementById('select-dir');
const pickerPathEl = document.getElementById('picker-path');
const pickerListEl = document.getElementById('picker-list');
const pickerChooseButton = document.getElementById('picker-choose');
const pickerCancelButton = document.getElementById('picker-cancel');
const fileAccessEl = document.getElementById('file-access');
const openDetailsButton = document.getElementById('open-details');

let rootText = '';
let rootUrl = null;
// URLs of open directories, so Reload or reopening the panel restores the tree as it was.
let expanded = new Set();
// Directories that had a shown file on the previous scan, so Reload does not hide and re-show them.
let previousHasMatch = new Set();

// Filter settings, saved in chrome.storage.local. A panel reads them when it opens, so a change
// does not reach panels that are already open.
let filterOn = true;
let filterExts = [...TEXT_EXTS];
let showBinary = false;

// Both "D:\Projects" and "file:///D:/Projects" become "file:///D:/Projects/".
function toDirUrl(input) {
  let value = input.trim();
  if (!value) return null;
  if (!/^file:/i.test(value)) {
    value = 'file:///' + value.replace(/\\/g, '/').replace(/^\/+/, '');
  }
  if (!value.endsWith('/')) value += '/';
  return new URL(value).href;
}

function toDisplayPath(url) {
  try {
    return decodeURIComponent(url.replace(/^file:\/\/\//i, ''));
  } catch {
    return url;
  }
}

// Compare URLs ignoring case and percent-encoding, since Windows paths are case-insensitive.
function urlKey(url) {
  const withoutHash = url.split('#')[0];
  try {
    return decodeURIComponent(withoutHash).toLowerCase();
  } catch {
    return withoutHash.toLowerCase();
  }
}

function saveTabState() {
  chrome.storage.session.set({ [stateKey]: { root: rootText, expanded: [...expanded] } });
}

// Chrome's listing page has one addRow(name, url, isdir, size, ...) call per entry,
// and its arguments are valid JSON, so they parse directly.
function parseListing(html, dirUrl) {
  const entries = [];
  for (const match of html.matchAll(/addRow\((.*?)\);<\/script>/g)) {
    let args;
    try {
      args = JSON.parse('[' + match[1] + ']');
    } catch {
      continue;
    }
    const [name, href, isDirFlag] = args;
    if (name === '..') continue;
    const isDirectory = isDirFlag === 1 || isDirFlag === true;
    const relative = isDirectory && !href.endsWith('/') ? href + '/' : href;
    entries.push({ name, url: new URL(relative, dirUrl).href, isDirectory });
  }
  entries.sort((a, b) =>
    (b.isDirectory - a.isDirectory) ||
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return entries;
}

// Listings keyed by directory URL, cleared on Reload or when the root changes.
const listingCache = new Map();

// Depth limit for scans, so junctions or symlinks that loop back cannot scan forever.
const MAX_SCAN_DEPTH = 20;

// fetch() rejects the file: scheme; XHR can read it when the extension has file access.
function readDir(dirUrl) {
  if (!listingCache.has(dirUrl)) {
    const listing = new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', dirUrl);
      xhr.onload = () => resolve(parseListing(xhr.responseText, dirUrl));
      xhr.onerror = () => reject(new Error('Cannot read ' + toDisplayPath(dirUrl)));
      xhr.send();
    });
    listing.catch(() => listingCache.delete(dirUrl));
    listingCache.set(dirUrl, listing);
  }
  return listingCache.get(dirUrl);
}

// ".gitignore" has the extension "gitignore", and "LICENSE" has none.
function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function isFiltering() {
  return (filterOn && filterExts.length > 0) || !showBinary;
}

// Whether a file is shown under the current filter settings.
function fileTest() {
  const exts = filterOn && filterExts.length ? new Set(filterExts) : null;
  return (name) => {
    const ext = extensionOf(name);
    return (showBinary || !BINARY_EXTS.has(ext)) && (!exts || exts.has(ext));
  };
}

// One scan per filter setting. A scan still running when the filter changes keeps its own
// cache and test, so its results never mix with the new scan.
function newScan() {
  return { cache: new Map(), test: fileTest() };
}

let scan = newScan();

// Whether a shown file exists anywhere below the directory. Stops at the first match.
function containsMatch(currentScan, dirUrl, depth = 0) {
  if (!currentScan.cache.has(dirUrl)) {
    currentScan.cache.set(dirUrl, (async () => {
      if (depth > MAX_SCAN_DEPTH) return false;
      let entries;
      try {
        entries = await readDir(dirUrl);
      } catch {
        return false;
      }
      if (entries.some((entry) => !entry.isDirectory && currentScan.test(entry.name))) return true;
      for (const entry of entries) {
        if (entry.isDirectory && await containsMatch(currentScan, entry.url, depth + 1)) return true;
      }
      return false;
    })());
  }
  return currentScan.cache.get(dirUrl);
}

// Marks the directory once the scan finishes; while filtering, CSS hides directories without has-match.
async function markDirHasMatch(li, dirUrl) {
  const currentScan = scan;
  const hasMatch = await containsMatch(currentScan, dirUrl);
  if (currentScan === scan) li.classList.toggle('has-match', hasMatch);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  chevron: ['M9 6l6 6-6 6'],
  folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  'folder-open': ['M3 17V7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1', 'M3 17l2.6-6a1.5 1.5 0 0 1 1.4-1h13a1 1 0 0 1 .9 1.4L18.4 18a1.5 1.5 0 0 1-1.4 1H5a2 2 0 0 1-2-2z'],
  file: ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5'],
  close: ['M7 7l10 10', 'M17 7L7 17'],
};

function icon(name, className) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', className);
  for (const d of ICON_PATHS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

// File type icon from Material Icon Theme (file-icons/), matched by file name first, then by
// extension. Files with no match get the plain file icon. Icons with a _light variant switch
// with the color scheme.
function fileIcon(name) {
  const lower = name.toLowerCase();
  const iconName = FILE_ICONS.fileNames[lower] ?? FILE_ICONS.fileExtensions[extensionOf(lower)];
  if (!iconName) return icon('file', 'icon');
  const picture = document.createElement('picture');
  picture.className = 'file-icon';
  if (FILE_ICONS.light.includes(iconName)) {
    const light = document.createElement('source');
    light.srcset = `file-icons/${iconName}_light.svg`;
    light.media = '(prefers-color-scheme: light)';
    picture.append(light);
  }
  const img = document.createElement('img');
  img.src = `file-icons/${iconName}.svg`;
  img.alt = '';
  picture.append(img);
  return picture;
}

// A tree row: chevron (or an empty slot of the same width), icons, then the label.
function treeRow(label, hasChevron, icons) {
  const row = document.createElement('div');
  row.className = 'row';
  row.title = label;
  const twistie = hasChevron ? icon('chevron', 'twistie') : document.createElement('span');
  twistie.classList.add('twistie');
  const text = document.createElement('span');
  text.className = 'label';
  text.textContent = label;
  row.append(twistie, ...icons, text);
  return row;
}

function messageItem(text, isError = false) {
  const li = document.createElement('li');
  li.className = isError ? 'message error' : 'message';
  li.textContent = text;
  return li;
}

// Builds the child list, then reopens child directories listed in expanded.
async function renderEntries(ul, entries) {
  ul.replaceChildren();
  if (!entries.length) {
    ul.append(messageItem('(empty)'));
    return;
  }
  // Nesting level of this list; CSS uses --depth for row indent and indent guides.
  const depth = Number(ul.style.getPropertyValue('--depth')) || 0;
  const reopening = [];
  for (const entry of entries) {
    const li = document.createElement('li');

    if (entry.isDirectory) {
      li.className = previousHasMatch.has(entry.url) ? 'dir has-match' : 'dir';
      li.dataset.url = entry.url;
      const row = treeRow(entry.name, true, [icon('folder', 'icon folder'), icon('folder-open', 'icon folder-open')]);
      row.addEventListener('click', () => toggleDir(li, entry));
      const childList = document.createElement('ul');
      childList.style.setProperty('--depth', depth + 1);
      li.append(row, childList);
      markDirHasMatch(li, entry.url);
      if (expanded.has(entry.url)) reopening.push(openDir(li, entry));
    } else {
      li.className = 'file';
      li.dataset.name = entry.name;
      li.classList.toggle('filtered-out', !scan.test(entry.name));
      const row = treeRow(entry.name, false, [fileIcon(entry.name)]);
      row.dataset.url = entry.url;
      row.addEventListener('click', (event) => openFile(entry.url, event.ctrlKey || event.metaKey));
      row.addEventListener('auxclick', (event) => {
        if (event.button === 1) openFile(entry.url, true);
      });
      li.append(row);
    }
    ul.append(li);
  }
  await Promise.all(reopening);
}

async function openDir(li, entry) {
  li.classList.add('open');
  expanded.add(entry.url);
  if (li.dataset.loaded) return;
  li.dataset.loaded = '1';
  const childList = li.querySelector(':scope > ul');
  childList.replaceChildren(messageItem('Loading...'));
  try {
    await renderEntries(childList, await readDir(entry.url));
  } catch (error) {
    delete li.dataset.loaded;
    childList.replaceChildren(messageItem(error.message, true));
  }
}

async function toggleDir(li, entry) {
  if (li.classList.contains('open')) {
    li.classList.remove('open');
    expanded.delete(entry.url);
  } else {
    await openDir(li, entry);
    syncTab(false);
  }
  saveTabState();
}

// Opens the file in the panel's tab, where the browser or a viewer extension renders it. Ctrl+click or
// middle-click opens a new tab that gets its own panel with the same root and open directories.
async function openFile(url, inNewTab) {
  if (!inNewTab) {
    await chrome.tabs.update(panelTabId, { url });
    return;
  }
  const tab = await chrome.tabs.create({ url, active: false, openerTabId: panelTabId });
  await chrome.storage.session.set({ [`tab:${tab.id}`]: { root: rootText, expanded: [...expanded] } });
  await chrome.sidePanel.setOptions({ tabId: tab.id, path: `panel.html?tabId=${tab.id}`, enabled: true });
}

function highlight(url, scroll) {
  for (const row of treeEl.querySelectorAll('.row.current')) row.classList.remove('current');
  if (!url) return;
  const key = urlKey(url);
  for (const row of treeEl.querySelectorAll('.file > .row')) {
    if (urlKey(row.dataset.url) === key) {
      row.classList.add('current');
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }
  }
}

async function syncTab(scroll) {
  try {
    const tab = await chrome.tabs.get(panelTabId);
    highlight(tab.url, scroll);
  } catch {
    // The tab was closed.
  }
}

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

// Rereads the whole tree. The new tree is built off-DOM and swapped in when complete,
// so open directories stay open and the scroll position is kept.
async function loadRoot() {
  previousHasMatch = new Set([...treeEl.querySelectorAll('.dir.has-match')].map((li) => li.dataset.url));
  listingCache.clear();
  scan = newScan();
  if (!rootUrl) {
    treeEl.replaceChildren();
    setStatus('Enter a root directory and click Open.');
    return;
  }
  if (!treeEl.childElementCount) setStatus('Loading...');
  const scrollTop = document.scrollingElement.scrollTop;
  try {
    const entries = await readDir(rootUrl);
    const fresh = document.createElement('ul');
    await renderEntries(fresh, entries);
    treeEl.replaceChildren(...fresh.childNodes);
    document.scrollingElement.scrollTop = scrollTop;
    setStatus(toDisplayPath(rootUrl));
    syncTab(false);
  } catch (error) {
    treeEl.replaceChildren();
    setStatus(error.message + '. Check the path.', true);
  }
}

// Uses the input value as the new root directory.
function openRoot() {
  try {
    rootUrl = toDirUrl(rootInput.value);
  } catch {
    setStatus('Invalid path.', true);
    return;
  }
  rootText = rootInput.value.trim();
  expanded = new Set();
  treeEl.replaceChildren();
  chrome.storage.local.set({ root: rootText });
  saveTabState();
  loadRoot();
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  openRoot();
});

// Directory selection browses inside the panel. The browser's folder picker never exposes
// the absolute path, and the tree needs it to build file:// URLs.
// pickerUrl is null while the drive list is shown.
let pickerUrl = null;

const DRIVE_ROOT_RE = /^file:\/\/\/[A-Za-z]:\/$/;

function toWindowsPath(url) {
  const path = toDisplayPath(url).replace(/\//g, '\\');
  return /^[A-Za-z]:\\$/.test(path) ? path : path.replace(/\\$/, '');
}

function probeDrive(letter) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', `file:///${letter}:/`);
    xhr.onload = () => resolve(true);
    xhr.onerror = () => resolve(false);
    xhr.send();
  });
}

async function listDrives() {
  const letters = [...'CDEFGHIJKLMNOPQRSTUVWXYZ'];
  const exists = await Promise.all(letters.map(probeDrive));
  return letters
    .filter((_, index) => exists[index])
    .map((letter) => ({ name: `${letter}:`, url: `file:///${letter}:/` }));
}

function pickerItem(label, targetUrl) {
  const li = document.createElement('li');
  li.className = 'picker-dir';
  const row = treeRow(label, true, [icon('folder', 'icon')]);
  row.addEventListener('click', () => showPicker(targetUrl));
  li.append(row);
  return li;
}

async function showPicker(url) {
  pickerUrl = url;
  document.body.classList.add('picking');
  pickerPathEl.textContent = url ? toWindowsPath(url) : 'This PC';
  pickerChooseButton.disabled = !url;
  const upItem = url ? [pickerItem('..', DRIVE_ROOT_RE.test(url) ? null : new URL('..', url).href)] : [];
  pickerListEl.replaceChildren(...upItem, messageItem('Loading...'));

  let items;
  try {
    items = url ? (await readDir(url)).filter((entry) => entry.isDirectory) : await listDrives();
  } catch (error) {
    if (pickerUrl === url) pickerListEl.replaceChildren(...upItem, messageItem(error.message, true));
    return;
  }
  // The user moved to another directory while this one was loading.
  if (pickerUrl !== url) return;
  const children = items.map((item) => pickerItem(item.name, item.url));
  pickerListEl.replaceChildren(...upItem, ...(children.length ? children : [messageItem('(no subdirectories)')]));
}

function hidePicker() {
  document.body.classList.remove('picking');
  pickerListEl.replaceChildren();
}

selectDirButton.addEventListener('click', () => showPicker(rootUrl));

pickerChooseButton.addEventListener('click', () => {
  rootInput.value = toWindowsPath(pickerUrl);
  hidePicker();
  openRoot();
});

pickerCancelButton.addEventListener('click', hidePicker);

// "md, .txt *.json yaml" becomes ["md", "txt", "json", "yaml"].
function parseExts(text) {
  return text.split(/[\s,;]+/).map((part) => part.replace(/^\*?\.+/, '').toLowerCase()).filter(Boolean);
}

function chip(ext) {
  const el = document.createElement('span');
  el.className = 'chip';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.title = `Remove ${ext}`;
  remove.append(icon('close', 'chip-icon'));
  remove.addEventListener('click', () => setExts(filterExts.filter((other) => other !== ext)));
  el.append(ext, remove);
  return el;
}

function renderFilter() {
  filterOnBox.checked = filterOn;
  showBinaryBox.checked = showBinary;
  chipListEl.replaceChildren(...filterExts.map(chip));
  const added = new Set(filterExts);
  for (const option of presetSelect.options) {
    if (option.value) option.disabled = added.has(option.value);
  }
  filterButton.classList.toggle('active', filterOn && filterExts.length > 0);
  document.body.classList.toggle('filtering', isFiltering());
}

// Starts a new scan and reapplies the filter to the tree already on screen.
function applyFilter() {
  scan = newScan();
  renderFilter();
  for (const li of treeEl.querySelectorAll('li.file')) li.classList.toggle('filtered-out', !scan.test(li.dataset.name));
  for (const li of treeEl.querySelectorAll('li.dir')) markDirHasMatch(li, li.dataset.url);
  chrome.storage.local.set({ filterOn, filterExts, showBinary });
}

function setExts(exts) {
  filterExts = [...new Set(exts)].sort();
  applyFilter();
}

presetSelect.append(...PRESET_EXTS.map((ext) => new Option(ext, ext)));

filterButton.addEventListener('click', () => {
  const open = document.body.classList.toggle('filter-open');
  filterButton.setAttribute('aria-expanded', String(open));
});

filterOnBox.addEventListener('change', () => {
  filterOn = filterOnBox.checked;
  applyFilter();
});

showBinaryBox.addEventListener('change', () => {
  showBinary = showBinaryBox.checked;
  applyFilter();
});

extInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const exts = parseExts(extInput.value);
  extInput.value = '';
  if (exts.length) setExts([...filterExts, ...exts]);
});

presetSelect.addEventListener('change', () => {
  const ext = presetSelect.value;
  presetSelect.value = '';
  if (ext) setExts([...filterExts, ext]);
});

resetExtsButton.addEventListener('click', () => setExts(TEXT_EXTS));

refreshButton.addEventListener('click', loadRoot);

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === panelTabId && changeInfo.url) syncTab(true);
});

// A tab without its own state starts from the most recently used root.
(async () => {
  if (!Number.isInteger(panelTabId)) {
    setStatus('This panel is not attached to a tab. Close it and click the File Tree icon again.', true);
    return;
  }
  const [local, session] = await Promise.all([
    chrome.storage.local.get({ root: '', filterOn: true, filterExts: TEXT_EXTS, showBinary: false }),
    chrome.storage.session.get(stateKey),
  ]);
  filterOn = local.filterOn;
  filterExts = local.filterExts;
  showBinary = local.showBinary;
  renderFilter();
  const state = session[stateKey] ?? { root: local.root, expanded: [] };
  rootText = state.root;
  expanded = new Set(state.expanded);
  rootInput.value = rootText;
  try {
    rootUrl = toDirUrl(rootText);
  } catch {
    rootUrl = null;
  }
  // Without file access no folder can be read, so the controls that read one stay disabled
  // (panel.html starts them disabled). Turning access on reloads the extension, which closes
  // the panel, so the check only runs when the panel opens.
  if (!(await chrome.extension.isAllowedFileSchemeAccess())) {
    fileAccessEl.hidden = false;
    return;
  }
  for (const control of [form.querySelector('button[type="submit"]'), selectDirButton, refreshButton]) {
    control.disabled = false;
  }
  await loadRoot();
})().catch((error) => {
  console.error(error);
  const message = String(error?.message || error).replace(/\.$/, '');
  setStatus(`${message}. Close the panel and click the File Tree icon again.`, true);
});

openDetailsButton.addEventListener('click', () => {
  chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
});
