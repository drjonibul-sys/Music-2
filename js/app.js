// Интерфейс плеера: библиотека, избранное, плейлисты, эквалайзер, настройки.

import * as db from './db.js';
import { readTags } from './tags.js';
import { Player, EQ_BANDS, EQ_FREQS, EQ_PRESETS } from './audio.js';
import { APP_VERSION } from './version.js';
import { checkForUpdate, applyUpdate } from './updates.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const SETTINGS_KEY = 'mp:settings:v1';
const APPEARANCES = ['studio', 'analog', 'pulse'];
const DEFAULT_SETTINGS = {
  volume: 0.85,
  eqEnabled: true,
  bands: new Array(EQ_FREQS.length).fill(0),
  preamp: 0,
  preset: 'Плоский',
  customPresets: {},
  repeat: 'off',
  shuffle: false,
  sort: 'added',
  gapless: true,
  theme: 'auto',
  appearance: 'studio',
  dynamicAccent: true,
};

const settings = loadSettings();
const state = {
  tracks: [],
  playlists: [],
  view: 'library',
  playlistId: null,
  folder: null,
  query: '',
  sort: settings.sort,
  limit: 200,
  rate: 1,
};

const player = new Player();
player.setVolume(settings.volume);
player.setEqEnabled(settings.eqEnabled);
player.setBands(settings.bands);
player.setPreamp(settings.preamp);
player.setRepeat(settings.repeat);
player.setShuffle(settings.shuffle);
player.setGapless(settings.gapless);
player.bindMediaSessionHandlers();

let seeking = false;
let toastTimer = null;
let editingId = null;
let pendingArtFile = null;

/* ------------------------------- Утилиты ------------------------------- */

function loadSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    const merged = { ...DEFAULT_SETTINGS, ...stored };
    if (!Array.isArray(merged.bands) || merged.bands.length !== EQ_FREQS.length) {
      merged.bands = new Array(EQ_FREQS.length).fill(0);
    }
    if (!merged.customPresets || typeof merged.customPresets !== 'object') merged.customPresets = {};
    if (!APPEARANCES.includes(merged.appearance)) merged.appearance = 'studio';
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS, bands: new Array(EQ_FREQS.length).fill(0) };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* приватный режим — настройки просто не сохранятся */
  }
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function fmtTime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtSize(bytes) {
  if (!bytes) return '0 МБ';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} ГБ`;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} МБ`;
}

function fmtDb(value) {
  const rounded = Math.round(value * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded} дБ`;
}

const AUDIO_EXT = /\.(mp3|mp2|flac|m4a|m4b|aac|alac|wav|wave|ogg|oga|opus|aiff|aif)$/i;

// На iPhone выбор папки браузер не поддерживает — остаётся выбор файлов.
const IS_IOS =
  /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function isAudioFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('audio/')) return true;
  return AUDIO_EXT.test(file.name || '');
}

function trackKey(file) {
  return `${file.name}|${file.size}|${file.lastModified || 0}`;
}

function byId(id) {
  return state.tracks.find((track) => track.id === id) || null;
}

function trackSubtitle(track) {
  return [track.artist || 'Неизвестный исполнитель', track.format, track.album]
    .filter(Boolean)
    .join(' · ');
}

/* ------------------------------- Иконки ------------------------------- */

const ICONS = {
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M8 5h3v14H8zM13 5h3v14h-3z" fill="currentColor" stroke="none"/>',
  next: '<path d="M6 5l9 7-9 7z" fill="currentColor" stroke="none"/><path d="M17 5h2v14h-2z" fill="currentColor" stroke="none"/>',
  prev: '<path d="M18 5l-9 7 9 7z" fill="currentColor" stroke="none"/><path d="M5 5h2v14H5z" fill="currentColor" stroke="none"/>',
  shuffle:
    '<path d="M2 17h2.2c1.2 0 2.3-.5 3.1-1.5l6-7.2C14.1 7.3 15.2 7 16.4 7H22"/><path d="M18 3l4 4-4 4"/><path d="M2 7h2c1.3 0 2.4.6 3.2 1.6l.6.7"/><path d="M22 17h-5.6c-1.2 0-2.3-.4-3.1-1.3l-.5-.6"/><path d="M18 13l4 4-4 4"/>',
  repeat:
    '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  repeatOne:
    '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><path d="M11 11.5l1.5-1v5"/>',
  heart:
    '<path d="M20.8 5.2a5 5 0 0 0-7 0L12 7l-1.8-1.8a5 5 0 1 0-7 7L12 21l8.8-8.8a5 5 0 0 0 0-7z"/>',
  heartFilled:
    '<path d="M20.8 5.2a5 5 0 0 0-7 0L12 7l-1.8-1.8a5 5 0 1 0-7 7L12 21l8.8-8.8a5 5 0 0 0 0-7z" fill="currentColor"/>',
  list:
    '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1.2" fill="currentColor"/><circle cx="4" cy="12" r="1.2" fill="currentColor"/><circle cx="4" cy="18" r="1.2" fill="currentColor"/>',
  playlist:
    '<path d="M4 6h10M4 12h7M4 18h5"/><circle cx="17" cy="16" r="3"/><path d="M20 16V7l2-1"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  more: '<circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/>',
  eq: '<path d="M4 20V10M9 20V4M14 20V14M19 20V8"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
  music: '<circle cx="8" cy="17" r="3"/><path d="M11 17V5l9-2v9"/><circle cx="17" cy="14" r="3"/>',
  palette: '<path d="M12 3a9 9 0 1 0 0 18h1.2a2 2 0 0 0 1.4-3.4 1.7 1.7 0 0 1 1.2-2.9H18a3 3 0 0 0 3-3c0-4.8-4-8.7-9-8.7z"/><circle cx="7.5" cy="10" r=".8" fill="currentColor"/><circle cx="10" cy="7" r=".8" fill="currentColor"/><circle cx="14" cy="7.5" r=".8" fill="currentColor"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  trash: '<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/>',
};

function icon(name) {
  const path = ICONS[name] || ICONS.music;
  return `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

function paintIcons(root = document) {
  $$('[data-icon]', root).forEach((element) => {
    const label = element.textContent.trim();
    element.innerHTML = icon(element.dataset.icon) + (label ? `<span>${esc(label)}</span>` : '');
  });
}

/* ------------------------------- Вьюхи ------------------------------- */

function viewMeta() {
  if (state.view === 'favorites') return { title: 'Избранное', back: false };
  if (state.view === 'playlists') return { title: 'Плейлисты', back: false };
  if (state.view === 'playlist') {
    const playlist = state.playlists.find((p) => p.id === state.playlistId);
    return { title: playlist ? playlist.name : 'Плейлист', back: true };
  }
  if (state.view === 'folders') return { title: 'Папки', back: false };
  if (state.view === 'folder') return { title: state.folder || 'Папка', back: true };
  if (state.view === 'settings') return { title: 'Ещё', back: false };
  return { title: 'Библиотека', back: false };
}

function sortComparator(a, b) {
  switch (state.sort) {
    case 'title':
      return (a.title || '').localeCompare(b.title || '', 'ru');
    case 'artist':
      return (a.artist || '').localeCompare(b.artist || '', 'ru') ||
        (a.album || '').localeCompare(b.album || '', 'ru');
    case 'album':
      return (a.album || '').localeCompare(b.album || '', 'ru') ||
        (a.trackNo || 0) - (b.trackNo || 0);
    default:
      return (a.addedAt || 0) - (b.addedAt || 0);
  }
}

function visibleTracks() {
  let list;

  if (state.view === 'playlist') {
    const playlist = state.playlists.find((p) => p.id === state.playlistId);
    list = (playlist ? playlist.trackIds : []).map(byId).filter(Boolean);
  } else if (state.view === 'folder') {
    list = state.tracks.filter((track) => (track.folder || 'Без папки') === state.folder);
    list.sort(sortComparator);
  } else {
    list = state.tracks.slice();
    if (state.view === 'favorites') list = list.filter((track) => track.favorite);
    list.sort(sortComparator);
  }

  const query = state.query.trim().toLowerCase();
  if (query) {
    list = list.filter((track) =>
      `${track.title} ${track.artist} ${track.album} ${track.genre} ${track.folder || ''}`
        .toLowerCase()
        .includes(query),
    );
  }

  return list;
}

function currentList() {
  return visibleTracks();
}

function rowHtml(track) {
  const isCurrent = player.current && player.current.id === track.id;
  return `<li class="row${isCurrent ? ' is-current' : ''}" data-id="${esc(track.id)}">
    <span class="row__art"${track.artKey ? ` data-art="${esc(track.id)}"` : ''}></span>
    <span class="row__text">
      <span class="row__title">${esc(track.title)}</span>
      <span class="row__sub">${esc(trackSubtitle(track))}</span>
    </span>
    ${track.favorite ? `<span class="row__heart" aria-label="В избранном">${icon('heartFilled')}</span>` : ''}
    <span class="row__dur">${fmtTime(track.duration)}</span>
    <button class="row__more" data-act="more" data-id="${esc(track.id)}" aria-label="Действия с треком">⋯</button>
  </li>`;
}

function emptyHtml(favorites = false) {
  return `<div class="empty">
    <div class="empty__icon">${icon('music')}</div>
    <h2 class="empty__title">${favorites ? 'В избранном пока пусто' : 'Библиотека пуста'}</h2>
    <p class="empty__text">${
      favorites
        ? 'Нажмите ⋯ у трека и выберите «В избранное».'
        : 'Добавьте аудиофайлы из «Файлов» или из iCloud. Они сохранятся в памяти телефона и будут играть офлайн.'
    }</p>
    ${favorites ? '' : '<button class="btn" data-act="import">Добавить музыку</button>'}
    ${favorites ? '' : '<button class="btn btn--ghost" data-act="import-url">Добавить по ссылке из облака</button>'}
    ${favorites || IS_IOS ? '' : '<button class="btn btn--ghost" data-act="import-dir">Добавить папку</button>'}
  </div>`;
}

function tracksHtml(list) {
  if (!list.length) return emptyHtml(state.view === 'favorites');

  const shown = list.slice(0, state.limit);
  const rest = list.length - shown.length;

  return `<ul class="rows">${shown.map(rowHtml).join('')}</ul>${
    rest > 0 ? `<button class="btn btn--wide btn--ghost" data-act="load-more">Показать ещё ${rest}</button>` : ''
  }`;
}

function libraryView() {
  const list = visibleTracks();
  const totalBytes = state.tracks.reduce((sum, track) => sum + (track.size || 0), 0);

  return `<div class="view__head">
    <div class="view__stats">${state.tracks.length} треков · ${fmtSize(totalBytes)}</div>
    <div class="chips">
      ${[
        ['added', 'По добавлению'],
        ['title', 'По названию'],
        ['artist', 'По исполнителю'],
        ['album', 'По альбому'],
      ]
        .map(([key, label]) => `<button class="chip${state.sort === key ? ' is-on' : ''}" data-sort="${key}">${label}</button>`)
        .join('')}
      <button class="chip" data-act="create-playlist">+ Плейлист</button>
    </div>
  </div>
  ${tracksHtml(list)}`;
}

function favoritesView() {
  const list = visibleTracks();
  return `<div class="view__head">
    <div class="view__stats">${list.length} в избранном</div>
  </div>
  ${tracksHtml(list)}`;
}

function playlistsView() {
  const items = state.playlists
    .slice()
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .map((playlist) => `<li class="row" data-playlist="${esc(playlist.id)}">
      <span class="row__art row__art--playlist">${icon('playlist')}</span>
      <span class="row__text">
        <span class="row__title">${esc(playlist.name)}</span>
        <span class="row__sub">${playlist.trackIds.length} треков</span>
      </span>
      <button class="row__more" data-act="playlist-menu" data-id="${esc(playlist.id)}" aria-label="Действия с плейлистом">⋯</button>
    </li>`)
    .join('');

  return `<div class="view__head">
    <div class="view__stats">${state.playlists.length} плейлистов</div>
    <button class="btn" data-act="create-playlist">Создать плейлист</button>
  </div>
  ${state.playlists.length ? `<ul class="rows">${items}</ul>` : `<div class="empty">
    <div class="empty__icon">${icon('playlist')}</div>
    <h2 class="empty__title">Плейлистов пока нет</h2>
    <p class="empty__text">Соберите подборки под настроение: плейлист можно наполнить из библиотеки через меню ⋯.</p>
  </div>`}`;
}

function playlistView() {
  const playlist = state.playlists.find((p) => p.id === state.playlistId);
  if (!playlist) {
    return `<div class="empty"><h2 class="empty__title">Плейлист не найден</h2></div>`;
  }
  const list = visibleTracks();
  return `<div class="view__head">
    <div class="view__stats">${playlist.trackIds.length} треков</div>
    ${
      list.length
        ? '<button class="btn" data-act="play-playlist">Играть всё</button>'
        : ''
    }
    <p class="hint">Пополняйте плейлист из библиотеки: меню ⋯ у трека → «Добавить в плейлист».</p>
  </div>
  ${tracksHtml(list)}`;
}

function folderMap() {
  const map = new Map();

  for (const track of state.tracks) {
    const name = track.folder || 'Без папки';
    const entry = map.get(name) || { name, count: 0, size: 0 };
    entry.count += 1;
    entry.size += track.size || 0;
    map.set(name, entry);
  }

  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

function foldersView() {
  const folders = folderMap();
  if (!folders.length) return emptyHtml();

  return `<div class="view__head">
    <div class="view__stats">${folders.length} папок · ${state.tracks.length} треков</div>
    <p class="hint">Папки берутся из путей файлов. Если добавляли папку на компьютере, структура сохранилась.</p>
  </div>
  <ul class="rows">
    ${folders
      .map(
        (folder) => `<li class="row" data-folder="${esc(folder.name)}">
      <span class="row__art row__art--playlist">${icon('folder')}</span>
      <span class="row__text">
        <span class="row__title">${esc(folder.name)}</span>
        <span class="row__sub">${folder.count} треков · ${fmtSize(folder.size)}</span>
      </span>
    </li>`,
      )
      .join('')}
  </ul>`;
}

function folderView() {
  const list = visibleTracks();
  return `<div class="view__head">
    <div class="view__stats">${list.length} треков в папке</div>
    ${list.length ? '<button class="btn" data-act="play-list">Играть всё</button>' : ''}
  </div>
  ${tracksHtml(list)}`;
}

function settingsView() {
  return `<div class="view__head">
    <div class="view__stats">Настройки и хранилище</div>
  </div>

  <section class="card">
    <h3 class="card__title">Хранилище</h3>
    <div class="storage" id="storageText">Считаем занятое место…</div>
    <button class="btn btn--ghost" data-act="persist">Разрешить постоянное хранение</button>
    <p class="hint">iOS может очищать данные сайтов. Постоянное хранилище и установка на домашний экран снижают этот риск. Резервная копия — ниже.</p>
  </section>

  <section class="card">
    <h3 class="card__title">Звук</h3>
    <button class="btn btn--ghost" data-act="eq">Эквалайзер и пресеты</button>
    <p class="hint">10 полос: 32 Гц — 16 кГц. Настройки применяются и к MP3, и к FLAC.</p>
  </section>

  <section class="card">
    <h3 class="card__title">Библиотека</h3>
    <button class="btn btn--ghost" data-act="import">Добавить файлы</button>
    <button class="btn btn--ghost" data-act="import-url">Добавить по ссылке из облака</button>
    ${IS_IOS ? '' : '<button class="btn btn--ghost" data-act="import-dir">Добавить папку</button>'}
    <button class="btn btn--ghost" data-act="export">Экспорт: метаданные и настройки</button>
    <button class="btn btn--ghost" data-act="backup-import">Импорт резервной копии</button>
    <button class="btn btn--danger" data-act="clear">Очистить библиотеку</button>
    <p class="hint">Экспорт не копирует сами аудиофайлы — только избранное, плейлисты и настройки. Аудио хранится в памяти браузера.</p>
  </section>

  <section class="card">
    <h3 class="card__title">Воспроизведение</h3>
    <label class="field field--row">
      <span>Без паузы между треками</span>
      <input type="checkbox" id="gaplessToggle" ${settings.gapless ? 'checked' : ''} />
    </label>
    <p class="hint">Следующий трек готовится заранее и начинается за мгновение до конца текущего. В режиме перемешивания работает обычный переход.</p>
  </section>

  <section class="card">
    <h3 class="card__title">Оформление</h3>
    ${themeOptionsHtml()}
    <label class="field field--row">
      <span>Яркость</span>
      <select id="themeSelect">
        <option value="auto"${settings.theme === 'auto' ? ' selected' : ''}>Как в системе</option>
        <option value="dark"${settings.theme === 'dark' ? ' selected' : ''}>Тёмная</option>
        <option value="light"${settings.theme === 'light' ? ' selected' : ''}>Светлая</option>
      </select>
    </label>
    <label class="field field--row">
      <span>Акцентный цвет из обложки</span>
      <input type="checkbox" id="accentToggle" ${settings.dynamicAccent ? 'checked' : ''} />
    </label>
    <p class="hint">У каждой темы есть светлый и тёмный вариант, яркость переключается отдельно.</p>
  </section>

  <section class="card">
    <h3 class="card__title">Форматы</h3>
    <p class="hint">MP3, FLAC, ALAC/M4A, AAC, WAV, AIFF и OGG/Opus — если браузер умеет их декодировать. DSD и APE не поддерживаются.</p>
    <p class="hint">Это приложение навсегда остаётся офлайн: ни один файл не загружается на сервер.</p>
  </section>

  <section class="card">
    <h3 class="card__title">Обновление</h3>
    <p class="storage">ver. ${APP_VERSION}</p>
    <button class="btn btn--ghost" data-act="check-update">Проверить обновления</button>
    <p class="hint">Новая версия берётся из репозитория и ставится автоматически, когда музыка на паузе.</p>
  </section>

  <section class="card">
    <h3 class="card__title">На домашний экран</h3>
    <p class="hint">Safari → «Поделиться» → «На экран “Домой”». Тогда плеер запускается без строки браузера и играет при заблокированном экране.</p>
  </section>`;
}

function themeOptionsHtml() {
  const themes = [
    { id: 'studio', title: 'Studio', description: 'Спокойная студийная база с фиолетовым акцентом.' },
    { id: 'analog', title: 'Analog', description: 'Тёплые бумажные оттенки и медно-терракотовые детали.' },
    { id: 'pulse', title: 'Pulse', description: 'Глубокая сине-зелёная сцена с бирюзовыми сигналами.' },
  ];

  return `<div class="theme-options">
    ${themes.map((theme) => `<button class="theme-option${settings.appearance === theme.id ? ' is-selected' : ''}" type="button" data-appearance="${theme.id}" aria-pressed="${settings.appearance === theme.id}">
      <span class="theme-preview theme-preview--${theme.id}" data-color-mode="${document.documentElement.dataset.colorMode || 'dark'}" aria-hidden="true">
        <span class="theme-preview__top"><i></i><i></i></span>
        <span class="theme-preview__search"></span>
        <span class="theme-preview__track"><i></i><span><b></b><small></small></span></span>
        <span class="theme-preview__track"><i></i><span><b></b><small></small></span></span>
        <span class="theme-preview__bottom"><i></i><i></i><i></i></span>
      </span>
      <span class="theme-option__copy">
        <span class="theme-option__name">${theme.title}<span class="theme-option__check">✓</span></span>
        <span class="theme-option__description">${theme.description}</span>
      </span>
    </button>`).join('')}
  </div>`;
}

function renderView() {
  switch (state.view) {
    case 'favorites':
      return favoritesView();
    case 'playlists':
      return playlistsView();
    case 'playlist':
      return playlistView();
    case 'folders':
      return foldersView();
    case 'folder':
      return folderView();
    case 'settings':
      return settingsView();
    default:
      return libraryView();
  }
}

function render() {
  const meta = viewMeta();

  $('#topTitle').textContent = meta.title;
  $('#backBtn').hidden = !meta.back;
  $('#addBtn').hidden = state.view === 'settings';
  $('#searchbar').hidden = state.view === 'settings';
  $('#libraryPlayback').hidden = state.view !== 'library';
  // Панель управления внизу сдвигает тост наверх, чтобы он не закрывал кнопки.
  document.body.classList.toggle('has-library-dock', state.view === 'library');

  $$('#tabbar .tab').forEach((tab) => {
    const activeView =
      state.view === 'playlist' ? 'playlists' : state.view === 'folder' ? 'folders' : state.view;
    tab.classList.toggle('is-active', tab.dataset.view === activeView);
  });

  $('#view').innerHTML = renderView();
  hydrateArtwork();
  syncMini();
  syncNow();
  syncLibraryPlaybackControls();

  if (state.view === 'settings') refreshStorage();
}

/* ------------------------------- Обложки ------------------------------- */

const artCache = new Map();

async function artUrl(track) {
  if (!track || !track.artKey) return null;
  if (artCache.has(track.artKey)) return artCache.get(track.artKey);

  const blob = await db.getBlob(track.artKey);
  const url = blob ? URL.createObjectURL(blob) : null;
  artCache.set(track.artKey, url);
  return url;
}

async function hydrateArtwork() {
  $$('[data-art]').forEach(async (element) => {
    const track = byId(element.dataset.art);
    const url = await artUrl(track);
    if (url) element.style.backgroundImage = `url("${url}")`;
  });
}

/* ------------------------------- Мини-плеер и «сейчас играет» ------------------------------- */

function syncMini() {
  const track = player.current;
  $('#mini').hidden = !track;
  // Эквалайзер за названием трека: виден, пока выбран трек, и движется при воспроизведении.
  document.body.classList.toggle('has-track', Boolean(track));
  document.body.classList.toggle('is-playing', Boolean(track) && player.playing);
  syncEqMeters();
  if (!track) return;

  $('#miniTitle').textContent = track.title || 'Без названия';
  $('#miniSub').textContent = track.artist || 'Неизвестный исполнитель';
  $('#miniToggle').innerHTML = icon(player.playing ? 'pause' : 'play');

  artUrl(track).then((url) => {
    $('#miniArt').style.backgroundImage = url ? `url("${url}")` : '';
  });
}

/* ------------------------------- Фоновый эквалайзер ------------------------------- */

// Полоски бьются в фактический ритм трека: высоты берутся из спектра Web Audio.
const eqMeters = [];
let eqFrame = 0;

function collectEqMeters() {
  eqMeters.length = 0;
  $$('.eq-bg').forEach((element) => {
    eqMeters.push({ element, bars: $$('i', element) });
  });
}

function drawEqMeters() {
  eqFrame = 0;
  if (!player.playing) return;

  for (const meter of eqMeters) {
    const levels = player.levels(meter.bars.length);
    if (!levels) continue;

    const lastIndex = Math.max(1, meter.bars.length - 1);
    // Наклон выравниваем только когда трек звучит: в тишине полоски падают к полу.
    const tiltScale = Math.min(1, Math.max(...levels) / 0.3);

    const values = levels.map((level, index) => {
      // Спектр музыки спадает к верхам — выравниваем наклон, иначе правые полоски мертвы.
      const tilt = (index / lastIndex) * 0.45 * tiltScale;
      return Math.min(1, level + tilt);
    });

    // Самую громкую полоску каждой рамки тянем до потолка: иначе ряд выглядит пунктиром.
    const loudest = Math.max(...values);

    meter.bars.forEach((bar, index) => {
      const value = loudest > 0.12 ? values[index] / loudest : 0;

      // Контраст: тихие полоски не сливаются с минимумом, громкие не липнут к потолку.
      bar.style.height = `${Math.round(8 + Math.pow(value, 0.9) * 84)}%`;
    });
  }

  eqFrame = requestAnimationFrame(drawEqMeters);
}

function syncEqMeters() {
  const live = player.hasAnalyser() && eqMeters.length > 0;
  eqMeters.forEach((meter) => meter.element.classList.toggle('is-live', live));

  if (player.playing && live) {
    if (!eqFrame) eqFrame = requestAnimationFrame(drawEqMeters);
    return;
  }

  // На паузе полоски замирают на последних высотах, без спектра — работает анимация CSS.
  if (eqFrame) cancelAnimationFrame(eqFrame);
  eqFrame = 0;
  if (!live) {
    eqMeters.forEach((meter) => meter.bars.forEach((bar) => bar.style.removeProperty('height')));
  }
}

function syncNow() {
  const track = player.current;

  if (!track) {
    $('#nowTitle').textContent = 'Ничего не играет';
    $('#nowArtist').textContent = 'Добавьте музыку в библиотеку';
    $('#nowPlay').innerHTML = icon('play');
    $('#nowSeek').value = '0';
    $('#nowTime').textContent = '0:00';
    $('#nowDur').textContent = '0:00';
    $('#nowFav').classList.remove('is-on');
    return;
  }

  $('#nowTitle').textContent = track.title || 'Без названия';
  $('#nowArtist').textContent = [track.artist, track.album, track.format].filter(Boolean).join(' · ');
  $('#nowPlay').innerHTML = icon(player.playing ? 'pause' : 'play');
  $('#nowFav').classList.toggle('is-on', Boolean(track.favorite));
  $('#nowFav').innerHTML = `${icon(track.favorite ? 'heartFilled' : 'heart')}<span>${track.favorite ? 'В избранном' : 'В избранное'}</span>`;

  artUrl(track).then((url) => {
    $('#nowArt').style.backgroundImage = url ? `url("${url}")` : '';
    $('#nowArt').classList.toggle('has-art', Boolean(url));
  });

  syncModeButtons();
  syncSleepHint();
}

function syncLibraryPlaybackControls() {
  const previous = $('#libraryPrevious');
  const play = $('#libraryPlay');
  const next = $('#libraryNext');
  if (!previous || !play || !next) return;

  const hasTrack = Boolean(player.current);
  previous.disabled = !hasTrack;
  next.disabled = !hasTrack;
  play.disabled = !hasTrack && visibleTracks().length === 0;
  play.innerHTML = icon(hasTrack && player.playing ? 'pause' : 'play');
  play.setAttribute('aria-label', hasTrack && player.playing ? 'Пауза' : 'Воспроизвести');

  const shuffle = $('#libraryShuffle');
  if (shuffle) {
    shuffle.classList.toggle('is-on', player.shuffle);
    shuffle.setAttribute('aria-pressed', String(player.shuffle));
    shuffle.setAttribute(
      'aria-label',
      player.shuffle ? 'Перемешивание включено' : 'Перемешивание всех треков',
    );
  }

  const repeat = $('#libraryRepeat');
  if (repeat) {
    repeat.classList.toggle('is-on', player.repeat !== 'off');
    repeat.setAttribute('aria-pressed', String(player.repeat !== 'off'));
    repeat.innerHTML = icon(player.repeat === 'one' ? 'repeatOne' : 'repeat');
    repeat.setAttribute(
      'aria-label',
      player.repeat === 'one'
        ? 'Повтор одного трека включён'
        : player.repeat === 'all' ? 'Повтор всех треков включён' : 'Повтор одного или всех треков',
    );
  }
}

function toggleShuffle() {
  player.setShuffle(!player.shuffle);
  settings.shuffle = player.shuffle;
  saveSettings();
  syncModeButtons();
  syncLibraryPlaybackControls();
  syncSleepHint();
  toast(player.shuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
}

function cycleRepeat() {
  const order = ['off', 'all', 'one'];
  const next = order[(order.indexOf(player.repeat) + 1) % order.length];
  player.setRepeat(next);
  settings.repeat = next;
  saveSettings();
  syncModeButtons();
  syncLibraryPlaybackControls();
  syncSleepHint();
  toast(next === 'one' ? 'Повтор одного трека' : next === 'all' ? 'Повтор всех треков' : 'Повтор выключен');
}

function syncModeButtons() {
  $('#nowShuffle').classList.toggle('is-on', player.shuffle);
  const repeatIcon = player.repeat === 'one' ? 'repeatOne' : 'repeat';
  $('#nowRepeat').innerHTML = icon(repeatIcon);
  $('#nowRepeat').classList.toggle('is-on', player.repeat !== 'off');
}

function syncSleepHint() {
  const hint = $('#nowHint');

  if (player.sleepEndsAt) {
    const minutes = Math.max(1, Math.round((player.sleepEndsAt - Date.now()) / 60000));
    hint.textContent = `Таймер сна: остановка примерно через ${minutes} мин.`;
    return;
  }

  if (player.repeat === 'one') hint.textContent = 'Повтор одного трека';
  else if (player.repeat === 'all') hint.textContent = 'Повтор всей очереди';
  else if (player.shuffle) hint.textContent = 'Перемешивание включено';
  else hint.textContent = '';
}

/* ------------------------------- Плеер ------------------------------- */

function playTrack(id) {
  const list = currentList();
  const index = list.findIndex((track) => track.id === id);
  if (index < 0) return;
  player.playQueue(list, index);
}

async function toggleFavorite(id) {
  const track = byId(id);
  if (!track) return;
  track.favorite = !track.favorite;
  await db.putTrack(track);
  render();
  toast(track.favorite ? 'Добавлено в избранное' : 'Убрано из избранного');
}

/* ------------------------------- Плейлисты ------------------------------- */

async function createPlaylist(trackId = null) {
  const name = window.prompt('Название плейлиста', '');
  if (!name || !name.trim()) return;

  const playlist = {
    id: uid(),
    name: name.trim().slice(0, 60),
    trackIds: [],
    createdAt: Date.now(),
  };

  if (trackId) {
    const track = byId(trackId);
    if (track) playlist.trackIds.push(track.id);
  }

  state.playlists.push(playlist);
  await db.putPlaylist(playlist);
  render();
  toast(`Плейлист «${playlist.name}» создан`);
}

async function addToPlaylist(playlistId, trackId) {
  const playlist = state.playlists.find((p) => p.id === playlistId);
  if (!playlist || !byId(trackId)) return;
  if (playlist.trackIds.includes(trackId)) {
    toast('Трек уже в этом плейлисте');
    return;
  }
  playlist.trackIds.push(trackId);
  await db.putPlaylist(playlist);
  render();
  toast(`Добавлено в «${playlist.name}»`);
}

async function removeFromPlaylist(trackId) {
  const playlist = state.playlists.find((p) => p.id === state.playlistId);
  if (!playlist) return;
  playlist.trackIds = playlist.trackIds.filter((id) => id !== trackId);
  await db.putPlaylist(playlist);
  render();
  toast('Трек убран из плейлиста');
}

async function deletePlaylist(id) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  if (!window.confirm(`Удалить плейлист «${playlist.name}»? Треки останутся в библиотеке.`)) return;

  await db.deletePlaylist(id);
  state.playlists = state.playlists.filter((p) => p.id !== id);
  if (state.view === 'playlist' && state.playlistId === id) {
    state.view = 'playlists';
    state.playlistId = null;
  }
  render();
}

function openPlaylist(id) {
  state.view = 'playlist';
  state.playlistId = id;
  state.query = '';
  $('#searchInput').value = '';
  render();
}

function openFolder(name) {
  state.view = 'folder';
  state.folder = name;
  state.playlistId = null;
  state.query = '';
  $('#searchInput').value = '';
  render();
  $('#view').scrollTop = 0;
}

function goBack() {
  if (state.view === 'folder') {
    state.view = 'folders';
    state.folder = null;
  } else {
    state.view = 'playlists';
    state.playlistId = null;
  }
  state.query = '';
  $('#searchInput').value = '';
  render();
}

/* ------------------------------- Удаление ------------------------------- */

async function removeTracks(ids) {
  if (!ids.length) return;
  const question =
    ids.length === 1
      ? 'Удалить трек из библиотеки? Файл будет удалён из памяти телефона.'
      : `Удалить ${ids.length} треков из библиотеки?`;
  if (!window.confirm(question)) return;

  await db.removeTracks(ids);
  state.tracks = state.tracks.filter((track) => !ids.includes(track.id));

  for (const playlist of state.playlists) {
    if (playlist.trackIds.some((id) => ids.includes(id))) {
      playlist.trackIds = playlist.trackIds.filter((id) => !ids.includes(id));
      await db.putPlaylist(playlist);
    }
  }

  if (player.current && ids.includes(player.current.id)) {
    player.stop();
  }

  render();
  toast('Удалено');
}

async function clearLibrary() {
  if (!state.tracks.length) {
    toast('Библиотека уже пуста');
    return;
  }
  if (!window.confirm('Удалить всю музыку и плейлисты из памяти телефона? Это необратимо.')) return;

  player.stop();

  await db.removeTracks(state.tracks.map((track) => track.id));

  for (const playlist of state.playlists) {
    await db.deletePlaylist(playlist.id);
  }

  state.tracks = [];
  state.playlists = [];
  state.view = 'library';
  render();
  toast('Библиотека очищена');
}

/* ------------------------------- Импорт ------------------------------- */

function showImport(current, total) {
  $('#importOverlay').hidden = false;
  $('#importTitle').textContent = 'Импорт музыки';
  $('#importText').textContent = `${current} из ${total}`;
  $('#importBar').style.width = `${total ? (current / total) * 100 : 0}%`;
}

function hideImport() {
  $('#importOverlay').hidden = true;
}

function probeDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = document.createElement('audio');
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      audio.removeAttribute('src');
      resolve(value);
    };

    audio.preload = 'metadata';
    audio.addEventListener('loadedmetadata', () =>
      finish({ duration: Number.isFinite(audio.duration) ? audio.duration : 0, ok: true }),
    );
    audio.addEventListener('error', () => finish({ duration: 0, ok: false }));
    setTimeout(() => finish({ duration: 0, ok: false }), 6000);
    audio.src = url;
  });
}

function folderFromFile(file) {
  const relative = file.webkitRelativePath || '';
  if (!relative) return '';

  const parts = relative.split('/');
  parts.pop();
  return parts.join('/');
}

function folderFromUrl(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    parts.pop();
    return [parsed.hostname, ...parts].join('/');
  } catch {
    return 'Облако';
  }
}

function fileNameFromUrl(url, fallback) {
  try {
    const parsed = new URL(url);
    const name = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
    return name || fallback;
  } catch {
    return fallback;
  }
}

async function storeTrack(file, key, folder) {
  const info = await readTags(file);
  const probe = await probeDuration(file);
  if (!probe.ok) return 'unsupported';

  const id = uid();
  await db.putBlob(id, file);
  if (info.picture) await db.putBlob(`${id}:art`, info.picture);

  const track = {
    id,
    key,
    folder: folder || '',
    blobKey: id,
    artKey: info.picture ? `${id}:art` : null,
    title: info.title || file.name.replace(/\.[^.]+$/, ''),
    artist: info.artist || '',
    album: info.album || '',
    albumArtist: info.albumArtist || '',
    genre: info.genre || '',
    year: info.year || '',
    trackNo: info.trackNo || 0,
    format: info.formatLabel,
    size: file.size,
    duration: probe.duration,
    addedAt: Date.now(),
    favorite: false,
  };

  await db.putTrack(track);
  state.tracks.push(track);
  return 'added';
}

function finishImport(counts) {
  hideImport();
  state.limit = 200;
  render();

  const parts = [`добавлено: ${counts.added}`];
  if (counts.duplicate) parts.push(`уже были: ${counts.duplicate}`);
  if (counts.unsupported) parts.push(`формат не поддержан: ${counts.unsupported}`);
  if (counts.failed) parts.push(`ошибок: ${counts.failed}`);

  toast(counts.added ? parts.join(', ') : 'Новых файлов нет');
  applyPendingUpdate();
}

async function importFiles(fileList) {
  const files = Array.from(fileList || []).filter(isAudioFile);
  if (!files.length) {
    toast('Аудиофайлы не выбраны');
    return;
  }

  await db.requestPersistence();
  showImport(0, files.length);

  const knownKeys = new Set(state.tracks.map((track) => track.key));
  const counts = { added: 0, duplicate: 0, unsupported: 0, failed: 0 };

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const key = trackKey(file);

    try {
      if (knownKeys.has(key)) {
        counts.duplicate += 1;
      } else {
        const result = await storeTrack(file, key, folderFromFile(file));
        counts[result] += 1;
        if (result === 'added') knownKeys.add(key);
      }
    } catch (error) {
      console.warn('Не удалось импортировать', file.name, error);
      counts.failed += 1;
    }

    showImport(i + 1, files.length);
  }

  finishImport(counts);
}

async function importFromUrls(text) {
  const urls = text
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => /^https?:\/\//i.test(part));

  if (!urls.length) {
    toast('Вставьте ссылки http:// или https://');
    return;
  }

  await db.requestPersistence();
  closeSheet('urlSheet');
  showImport(0, urls.length);

  const knownKeys = new Set(state.tracks.map((track) => track.key));
  const counts = { added: 0, duplicate: 0, unsupported: 0, failed: 0 };

  for (let i = 0; i < urls.length; i += 1) {
    const url = urls[i];

    try {
      const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const blob = await response.blob();
      const name = fileNameFromUrl(url, `track-${i + 1}.mp3`);
      const file = new File([blob], name, {
        type: blob.type || 'audio/mpeg',
        lastModified: Date.now(),
      });

      if (!isAudioFile(file) && !(blob.type || '').startsWith('audio/')) {
        counts.unsupported += 1;
      } else {
        const key = `${name}|${blob.size}|url`;
        if (knownKeys.has(key)) {
          counts.duplicate += 1;
        } else {
          const result = await storeTrack(file, key, folderFromUrl(url));
          counts[result] += 1;
          if (result === 'added') knownKeys.add(key);
        }
      }
    } catch (error) {
      console.warn('Ссылка не открылась', url, error);
      counts.failed += 1;
    }

    showImport(i + 1, urls.length);
  }

  finishImport(counts);
  if (counts.failed) toast('Часть ссылок закрыта CORS или требует входа в облако');
}

/* ------------------------------- Резервная копия ------------------------------- */

async function exportBackup() {
  const data = {
    app: 'music-player',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: { ...settings },
    tracks: state.tracks.map((track) => ({ key: track.key, favorite: Boolean(track.favorite) })),
    playlists: state.playlists.map((playlist) => ({
      name: playlist.name,
      keys: playlist.trackIds.map((id) => (byId(id) ? byId(id).key : null)).filter(Boolean),
    })),
  };

  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `music-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
  toast('Резервная копия сохранена');
}

async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data !== 'object') throw new Error('Неверный формат');

    if (data.settings && typeof data.settings === 'object') {
      const next = { ...DEFAULT_SETTINGS, ...data.settings };
      if (!Array.isArray(next.bands) || next.bands.length !== EQ_FREQS.length) {
        next.bands = new Array(EQ_FREQS.length).fill(0);
      }
      if (!next.customPresets || typeof next.customPresets !== 'object') next.customPresets = {};
      if (!APPEARANCES.includes(next.appearance)) next.appearance = 'studio';
      Object.assign(settings, next);
      saveSettings();
      applySettingsToPlayer();
    }

    const favorites = new Set(
      (Array.isArray(data.tracks) ? data.tracks : [])
        .filter((track) => track && track.favorite)
        .map((track) => track.key),
    );

    for (const track of state.tracks) {
      const favorite = favorites.has(track.key);
      if (track.favorite !== favorite) {
        track.favorite = favorite;
        await db.putTrack(track);
      }
    }

    const byKey = new Map(state.tracks.map((track) => [track.key, track]));

    for (const entry of Array.isArray(data.playlists) ? data.playlists : []) {
      const name = String(entry && entry.name ? entry.name : '').trim();
      if (!name) continue;

      const ids = (Array.isArray(entry.keys) ? entry.keys : [])
        .map((key) => (byKey.get(key) ? byKey.get(key).id : null))
        .filter(Boolean);

      const existing = state.playlists.find(
        (playlist) => playlist.name.toLowerCase() === name.toLowerCase(),
      );

      if (existing) {
        existing.trackIds = ids;
        await db.putPlaylist(existing);
      } else {
        const playlist = { id: uid(), name, trackIds: ids, createdAt: Date.now() };
        state.playlists.push(playlist);
        await db.putPlaylist(playlist);
      }
    }

    render();
    syncEqUI();
    applyTheme();
    toast('Резервная копия применена');
  } catch (error) {
    console.warn(error);
    toast('Не удалось прочитать файл копии');
  }
}

function applySettingsToPlayer() {
  player.setVolume(settings.volume);
  player.setEqEnabled(settings.eqEnabled);
  player.setBands(settings.bands);
  player.setPreamp(settings.preamp);
  player.setRepeat(settings.repeat);
  player.setShuffle(settings.shuffle);
  player.setGapless(settings.gapless);
}

/* ------------------------------- Эквалайзер ------------------------------- */

function buildEq() {
  $('#eqBands').innerHTML = EQ_BANDS.map(
    (band, index) => `<div class="eq-row">
      <span class="eq-row__freq">${band.label}</span>
      <input type="range" data-band="${index}" min="-12" max="12" step="0.5" value="${settings.bands[index]}" aria-label="Полоса ${band.label} Гц" />
      <span class="eq-row__val" data-band-val="${index}">${fmtDb(settings.bands[index])}</span>
    </div>`,
  ).join('');

  buildPresetOptions();
  $('#eqPreamp').value = String(settings.preamp);
  $('#eqPreampVal').textContent = fmtDb(settings.preamp);
}

function buildPresetOptions() {
  const select = $('#eqPreset');
  const names = [...Object.keys(EQ_PRESETS), ...Object.keys(settings.customPresets)];
  select.innerHTML = names
    .map((name) => `<option value="${esc(name)}">${esc(name)}</option>`)
    .join('');
  if (names.includes(settings.preset)) select.value = settings.preset;
}

function syncEqUI() {
  $$('#eqBands input[data-band]').forEach((input) => {
    const index = Number(input.dataset.band);
    input.value = String(settings.bands[index]);
    const value = $(`[data-band-val="${index}"]`);
    if (value) value.textContent = fmtDb(settings.bands[index]);
  });

  $('#eqToggle').textContent = settings.eqEnabled ? 'Вкл' : 'Выкл';
  $('#eqToggle').classList.toggle('is-on', settings.eqEnabled);
  $('#eqPreamp').value = String(settings.preamp);
  $('#eqPreampVal').textContent = fmtDb(settings.preamp);
  $('#eqPreset').value = settings.preset;
}

function applyPreset(name) {
  const gains = EQ_PRESETS[name] || settings.customPresets[name];
  if (!gains) return;

  settings.preset = name;
  settings.bands = gains.slice(0, EQ_FREQS.length);
  while (settings.bands.length < EQ_FREQS.length) settings.bands.push(0);

  player.setBands(settings.bands);
  saveSettings();
  syncEqUI();
}

/* ------------------------------- Теги и обложка ------------------------------- */

async function openEdit(id) {
  const track = byId(id);
  if (!track) return;

  editingId = id;
  pendingArtFile = null;

  $('#editTitle').value = track.title || '';
  $('#editArtist').value = track.artist || '';
  $('#editAlbum').value = track.album || '';
  $('#editGenre').value = track.genre || '';
  $('#editYear').value = track.year || '';
  $('#editTrackNo').value = track.trackNo ? String(track.trackNo) : '';
  $('#editInfo').textContent = `${track.format} · ${fmtTime(track.duration)} · ${fmtSize(track.size)}`;

  const url = await artUrl(track);
  $('#editArt').style.backgroundImage = url ? `url("${url}")` : '';

  openSheet('editSheet');
}

async function saveEdit() {
  const track = byId(editingId);
  if (!track) return;

  track.title = $('#editTitle').value.trim() || track.title;
  track.artist = $('#editArtist').value.trim();
  track.album = $('#editAlbum').value.trim();
  track.genre = $('#editGenre').value.trim();
  track.year = $('#editYear').value.trim();
  track.trackNo = Number($('#editTrackNo').value) || 0;

  if (pendingArtFile) {
    if (track.artKey) {
      const cached = artCache.get(track.artKey);
      if (cached) {
        URL.revokeObjectURL(cached);
        artCache.delete(track.artKey);
      }
      await db.putBlob(track.artKey, pendingArtFile);
    } else {
      const artKey = `${track.id}:art`;
      await db.putBlob(artKey, pendingArtFile);
      track.artKey = artKey;
    }
  }

  await db.putTrack(track);
  pendingArtFile = null;
  closeSheet('editSheet');
  render();
  toast('Теги обновлены');
}

/* ------------------------------- Тема и акцент ------------------------------- */

function applyTheme() {
  const root = document.documentElement;
  root.dataset.appearance = APPEARANCES.includes(settings.appearance) ? settings.appearance : 'studio';

  if (settings.theme === 'light' || settings.theme === 'dark') root.dataset.theme = settings.theme;
  else delete root.dataset.theme;

  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.colorMode = settings.theme === 'light' || settings.theme === 'dark'
    ? settings.theme
    : systemDark ? 'dark' : 'light';

  syncThemePreviews();
  applyAccentFromArtwork(player.current);
}

// Миниатюры тем показывают тот же светлый или тёмный вариант, что и приложение.
function syncThemePreviews() {
  const colorMode = document.documentElement.dataset.colorMode || 'dark';
  $$('.theme-preview', $('#view')).forEach((preview) => {
    preview.dataset.colorMode = colorMode;
  });
}

function rgbHue(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  if (!delta) return 0;

  let hue;
  if (max === rn) hue = ((gn - bn) / delta) % 6;
  else if (max === gn) hue = (bn - rn) / delta + 2;
  else hue = (rn - gn) / delta + 4;

  return Math.round((hue * 60 + 360) % 360);
}

function dominantColor(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(value);
    };

    image.onload = () => {
      try {
        const size = 24;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, size, size);
        const data = context.getImageData(0, 0, size, size).data;

        let best = null;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const lightness = (max + min) / 2;
          if (lightness < 40 || lightness > 215) continue;

          const saturation = max === min ? 0 : (max - min) / (lightness > 127 ? 510 - max - min : max + min);
          const score = saturation * (1 - Math.abs(lightness - 140) / 220);
          if (!best || score > best.score) best = { score, r, g, b };
        }

        if (!best) {
          finish(null);
          return;
        }

        const hue = rgbHue(best.r, best.g, best.b);
        finish({
          primary: `hsl(${hue} 72% 62%)`,
          secondary: `hsl(${(hue + 34) % 360} 78% 58%)`,
        });
      } catch {
        finish(null);
      }
    };

    image.onerror = () => finish(null);
    setTimeout(() => finish(null), 4000);
    image.src = url;
  });
}

let accentRequest = 0;

async function applyAccentFromArtwork(track) {
  const request = ++accentRequest;
  const root = document.documentElement.style;
  root.removeProperty('--accent');
  root.removeProperty('--accent-2');

  if (!settings.dynamicAccent || !track || !track.artKey) return;

  const blob = await db.getBlob(track.artKey);
  if (!blob || request !== accentRequest) return;

  const color = await dominantColor(blob);
  if (!color || request !== accentRequest || !settings.dynamicAccent) return;

  root.setProperty('--accent', color.primary);
  root.setProperty('--accent-2', color.secondary);
}

/* ------------------------------- Служебные панели ------------------------------- */

function openSheet(id) {
  const element = document.getElementById(id);
  if (!element) return;
  element.hidden = false;
  element.setAttribute('aria-hidden', 'false');
  // Пересчёт перед классом: панель уже показана, и переход из-за края срабатывает.
  void element.offsetHeight;
  element.classList.add('is-open');
  if (id !== 'actionSheet') document.body.classList.add('is-locked');
}

function closeSheet(id) {
  const element = document.getElementById(id);
  if (!element) return;
  element.classList.remove('is-open');
  element.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('is-locked');
  setTimeout(() => {
    if (!element.classList.contains('is-open')) element.hidden = true;
  }, 260);
}

function showActions(items, title = '') {
  $('#actionList').innerHTML =
    (title ? `<div class="actions__title">${esc(title)}</div>` : '') +
    items
      .map(
        (item) => `<button class="action${item.danger ? ' action--danger' : ''}" data-act="${esc(
          item.act,
        )}" data-id="${esc(item.id || '')}">${esc(item.label)}</button>`,
      )
      .join('');

  openSheet('actionSheet');
}

function showTrackActions(id) {
  const track = byId(id);
  if (!track) return;

  const items = [
    { label: track.favorite ? 'Убрать из избранного' : 'В избранное', act: 'favorite', id },
    { label: 'Добавить в плейлист', act: 'pick-playlist', id },
    { label: 'Изменить теги и обложку', act: 'edit', id },
  ];

  if (state.view === 'playlist') {
    items.push({ label: 'Убрать из плейлиста', act: 'remove-from-playlist', id });
  }

  items.push({ label: 'Удалить из библиотеки', act: 'delete', id, danger: true });
  showActions(items, track.title);
}

function pickPlaylist(trackId) {
  const items = state.playlists.map((playlist) => ({
    label: playlist.name,
    act: 'add-to-playlist',
    id: `${playlist.id}|${trackId}`,
  }));

  items.push({ label: 'Новый плейлист…', act: 'create-playlist', id: trackId });
  showActions(items, 'Добавить в плейлист');
}

function showSleepActions() {
  const items = [
    { label: 'Выключить таймер', act: 'sleep-set', id: '0' },
    { label: '15 минут', act: 'sleep-set', id: '15' },
    { label: '30 минут', act: 'sleep-set', id: '30' },
    { label: '45 минут', act: 'sleep-set', id: '45' },
    { label: '60 минут', act: 'sleep-set', id: '60' },
  ];
  showActions(items, 'Таймер сна');
}

function cycleRate() {
  const rates = [1, 1.25, 1.5, 0.75];
  const next = rates[(rates.indexOf(state.rate) + 1) % rates.length];
  state.rate = next;
  player.setPlaybackRate(next);
  $('#nowRate').textContent = `${next}×`;
}

async function refreshStorage() {
  const element = $('#storageText');
  if (!element) return;

  const estimate = await db.storageEstimate();
  const persisted = await db.isPersisted();
  const used = estimate && estimate.usage ? fmtSize(estimate.usage) : '—';
  const quota = estimate && estimate.quota ? fmtSize(estimate.quota) : '—';
  const share = estimate && estimate.quota ? Math.min(100, (estimate.usage / estimate.quota) * 100) : 0;

  element.innerHTML = `
    <div class="storage__row"><span>Занято</span><strong>${used}</strong></div>
    <div class="storage__row"><span>Доступно</span><strong>${quota}</strong></div>
    <div class="storage__bar"><i style="width:${share.toFixed(1)}%"></i></div>
    <div class="storage__row"><span>Постоянное хранение</span><strong>${persisted ? 'разрешено' : 'не разрешено'}</strong></div>`;
}

async function persistStorage() {
  const granted = await db.requestPersistence();
  toast(granted ? 'Постоянное хранение разрешено' : 'Браузер не дал постоянное хранение');
  refreshStorage();
}

/* ------------------------------- Обновления ------------------------------- */

const UPDATE_CHECK_EVERY_MS = 15 * 60 * 1000;
let pendingUpdate = null;
let approvedUpdate = false;
let deferredUpdate = null;
let lastUpdateCheck = 0;

// Установка не прерывает музыку или импорт, даже если пользователь уже подтвердил её.
function canUpdateNow() {
  return !player.playing && $('#importOverlay').hidden;
}

function applyPendingUpdate() {
  if (!pendingUpdate || !approvedUpdate || !canUpdateNow()) return;
  const version = pendingUpdate;
  pendingUpdate = null;
  approvedUpdate = false;
  deferredUpdate = null;
  if (!applyUpdate(version)) toast('Не удалось обновить: закройте приложение и откройте снова');
}

async function checkUpdates(manual = false) {
  lastUpdateCheck = Date.now();
  const result = await checkForUpdate();

  if (!result.ok) {
    if (manual) toast('Не удалось проверить обновления: нет сети');
    return;
  }
  if (!result.latest) {
    if (manual) toast(`Установлена последняя версия: ver. ${APP_VERSION}`);
    return;
  }

  if (deferredUpdate === result.latest && !manual) return;
  if (pendingUpdate === result.latest && approvedUpdate) {
    applyPendingUpdate();
    return;
  }

  pendingUpdate = result.latest;
  approvedUpdate = false;
  showActions(
    [
      { label: 'Установить сейчас', act: 'install-update', id: pendingUpdate },
      { label: 'Позже', act: 'defer-update', id: pendingUpdate },
    ],
    `Доступно обновление ver. ${pendingUpdate}`,
  );
}

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.hidden = false;
  requestAnimationFrame(() => element.classList.add('is-open'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    element.classList.remove('is-open');
    setTimeout(() => {
      element.hidden = true;
    }, 250);
  }, 2600);
}

/* ------------------------------- Обработчик действий ------------------------------- */

async function handleAction(act, id) {
  switch (act) {
    case 'import':
      $('#fileInput').click();
      break;
    case 'check-update':
      await checkUpdates(true);
      break;
    case 'install-update':
      if (id !== pendingUpdate) break;
      approvedUpdate = true;
      deferredUpdate = null;
      if (canUpdateNow()) applyPendingUpdate();
      else toast(player.playing ? 'Обновление установится после паузы' : 'Обновление установится после завершения импорта');
      break;
    case 'defer-update':
      if (id === pendingUpdate) {
        approvedUpdate = false;
        deferredUpdate = id;
        toast(`Обновление ver. ${id} отложено`);
      }
      break;
    case 'import-dir':
      $('#dirInput').click();
      break;
    case 'favorite':
      await toggleFavorite(id);
      break;
    case 'pick-playlist':
      pickPlaylist(id);
      break;
    case 'add-to-playlist': {
      const [playlistId, trackId] = String(id).split('|');
      await addToPlaylist(playlistId, trackId);
      break;
    }
    case 'remove-from-playlist':
      await removeFromPlaylist(id);
      break;
    case 'delete':
      await removeTracks([id]);
      break;
    case 'clear':
      await clearLibrary();
      break;
    case 'create-playlist':
      await createPlaylist(id || null);
      break;
    case 'playlist-menu': {
      const playlist = state.playlists.find((item) => item.id === id);
      if (!playlist) break;
      showActions(
        [
          { label: 'Открыть', act: 'open-playlist', id },
          { label: 'Удалить плейлист', act: 'delete-playlist', id, danger: true },
        ],
        playlist.name,
      );
      break;
    }
    case 'open-playlist':
      openPlaylist(id);
      break;
    case 'delete-playlist':
      await deletePlaylist(id);
      break;
    case 'play-playlist':
    case 'play-list': {
      const list = visibleTracks();
      if (list.length) player.playQueue(list, 0);
      break;
    }
    case 'open-folder':
      openFolder(id);
      break;
    case 'edit':
      await openEdit(id);
      break;
    case 'import-url':
      $('#urlInput').value = '';
      openSheet('urlSheet');
      break;
    case 'persist':
      await persistStorage();
      break;
    case 'export':
      await exportBackup();
      break;
    case 'backup-import':
      $('#backupInput').click();
      break;
    case 'eq':
      buildPresetOptions();
      syncEqUI();
      openSheet('eqSheet');
      break;
    case 'sleep':
      showSleepActions();
      break;
    case 'sleep-set':
      player.setSleepTimer(Number(id));
      syncSleepHint();
      toast(id === '0' ? 'Таймер сна выключен' : `Таймер сна: ${id} мин.`);
      break;
    case 'rate':
      cycleRate();
      break;
    case 'load-more':
      state.limit += 200;
      render();
      break;
    case 'back':
      goBack();
      break;
    default:
      break;
  }
}

/* ------------------------------- События ------------------------------- */

function bindEvents() {
  $('#addBtn').addEventListener('click', () => {
    const items = [
      { label: 'Выбрать файлы', act: 'import' },
      { label: 'Добавить по ссылке из облака', act: 'import-url' },
    ];
    if (!IS_IOS) items.push({ label: 'Добавить папку', act: 'import-dir' });
    showActions(items, 'Добавить музыку');
  });
  $('#backBtn').addEventListener('click', goBack);
  $('#libraryPlayback').addEventListener('click', (event) => {
    const control = event.target.closest('[data-library-control]');
    if (!control) return;

    switch (control.dataset.libraryControl) {
      case 'previous':
        player.previous();
        break;
      case 'play':
        if (player.current) player.toggle();
        else {
          const list = visibleTracks();
          if (list.length) player.playQueue(list, 0);
        }
        break;
      case 'next':
        player.next();
        break;
      case 'shuffle':
        toggleShuffle();
        break;
      case 'repeat':
        cycleRepeat();
        break;
      default:
        break;
    }
  });

  $('#searchInput').addEventListener('input', (event) => {
    state.query = event.target.value;
    state.limit = 200;
    render();
  });

  $$('#tabbar .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.view = tab.dataset.view;
      state.playlistId = null;
      state.query = '';
      $('#searchInput').value = '';
      render();
      $('#view').scrollTop = 0;
    });
  });

  $('#view').addEventListener('click', (event) => {
    // Только карточки тем: data-appearance есть и у <html>, и closest() нашёл бы его
    // для любого нажатия внутри вьюхи, заблокировав остальные кнопки.
    const appearanceButton = event.target.closest('.theme-option[data-appearance]');
    if (appearanceButton) {
      const appearance = appearanceButton.dataset.appearance;
      if (APPEARANCES.includes(appearance) && settings.appearance !== appearance) {
        settings.appearance = appearance;
        saveSettings();
        applyTheme();
        // Обновляем только отметки выбора: полный render() сбросил бы прокрутку настроек.
        $$('.theme-option', $('#view')).forEach((option) => {
          const selected = option.dataset.appearance === appearance;
          option.classList.toggle('is-selected', selected);
          option.setAttribute('aria-pressed', String(selected));
        });
      }
      return;
    }

    const moreButton = event.target.closest('[data-act="more"]');
    if (moreButton) {
      showTrackActions(moreButton.dataset.id);
      return;
    }

    const actionElement = event.target.closest('[data-act]');
    if (actionElement) {
      handleAction(actionElement.dataset.act, actionElement.dataset.id);
      return;
    }

    const sortElement = event.target.closest('[data-sort]');
    if (sortElement) {
      state.sort = sortElement.dataset.sort;
      settings.sort = state.sort;
      saveSettings();
      state.limit = 200;
      render();
      return;
    }

    const playlistRow = event.target.closest('[data-playlist]');
    if (playlistRow) {
      openPlaylist(playlistRow.dataset.playlist);
      return;
    }

    const folderRow = event.target.closest('[data-folder]');
    if (folderRow) {
      openFolder(folderRow.dataset.folder);
      return;
    }

    const row = event.target.closest('.row[data-id]');
    if (row) playTrack(row.dataset.id);
  });

  $('#actionList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const { act, id } = button.dataset;
    closeSheet('actionSheet');
    setTimeout(() => handleAction(act, id), 60);
  });

  $$('[data-close]').forEach((button) => {
    button.addEventListener('click', () => closeSheet(button.dataset.close));
  });

  $('#mini').addEventListener('click', (event) => {
    if (event.target.closest('#miniToggle')) {
      player.toggle();
      return;
    }
    if (event.target.closest('#miniNext')) {
      player.next();
      return;
    }
    syncNow();
    openSheet('nowSheet');
  });

  $('#nowPlay').addEventListener('click', () => player.toggle());
  $('#nowNext').addEventListener('click', () => player.next());
  $('#nowPrev').addEventListener('click', () => player.previous());
  $('#nowShuffle').addEventListener('click', toggleShuffle);
  $('#nowRepeat').addEventListener('click', cycleRepeat);
  $('#nowFav').addEventListener('click', () => {
    const track = player.current;
    if (track) toggleFavorite(track.id);
  });
  $('#nowEq').addEventListener('click', () => {
    buildPresetOptions();
    syncEqUI();
    openSheet('eqSheet');
  });
  $('#nowRate').addEventListener('click', cycleRate);
  $('#nowSleep').addEventListener('click', showSleepActions);

  $('#nowSeek').addEventListener('input', (event) => {
    seeking = true;
    const duration = player.duration;
    if (Number.isFinite(duration)) {
      const time = (Number(event.target.value) / 1000) * duration;
      $('#nowTime').textContent = fmtTime(time);
    }
  });

  $('#nowSeek').addEventListener('change', (event) => {
    const duration = player.duration;
    if (Number.isFinite(duration)) {
      player.seek((Number(event.target.value) / 1000) * duration);
    }
    seeking = false;
  });

  $('#eqBands').addEventListener('input', (event) => {
    const input = event.target.closest('input[data-band]');
    if (!input) return;
    const index = Number(input.dataset.band);
    const value = Number(input.value);
    settings.bands[index] = value;
    player.setBand(index, value);
    const label = $(`[data-band-val="${index}"]`);
    if (label) label.textContent = fmtDb(value);
    saveSettings();
  });

  $('#eqToggle').addEventListener('click', () => {
    settings.eqEnabled = !settings.eqEnabled;
    player.setEqEnabled(settings.eqEnabled);
    saveSettings();
    syncEqUI();
  });

  $('#eqPreset').addEventListener('change', (event) => {
    applyPreset(event.target.value);
    toast(`Пресет: ${event.target.value}`);
  });

  $('#eqSave').addEventListener('click', () => {
    const name = window.prompt('Название пресета', 'Мой пресет');
    if (!name || !name.trim()) return;
    settings.customPresets[name.trim()] = settings.bands.slice();
    settings.preset = name.trim();
    saveSettings();
    buildPresetOptions();
    syncEqUI();
    toast('Пресет сохранён');
  });

  $('#eqPreamp').addEventListener('input', (event) => {
    settings.preamp = Number(event.target.value);
    player.setPreamp(settings.preamp);
    $('#eqPreampVal').textContent = fmtDb(settings.preamp);
    saveSettings();
  });

  $('#fileInput').addEventListener('change', (event) => {
    importFiles(event.target.files);
    event.target.value = '';
  });

  $('#dirInput').addEventListener('change', (event) => {
    importFiles(event.target.files);
    event.target.value = '';
  });

  $('#backupInput').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) importBackup(file);
    event.target.value = '';
  });

  $('#urlAdd').addEventListener('click', () => importFromUrls($('#urlInput').value));
  $('#editSave').addEventListener('click', saveEdit);
  $('#editArtBtn').addEventListener('click', () => $('#artInput').click());

  $('#artInput').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) {
      pendingArtFile = file;
      const url = URL.createObjectURL(file);
      $('#editArt').style.backgroundImage = `url("${url}")`;
    }
    event.target.value = '';
  });

  $('#view').addEventListener('change', (event) => {
    const target = event.target;

    if (target.id === 'gaplessToggle') {
      settings.gapless = target.checked;
      player.setGapless(settings.gapless);
      saveSettings();
    } else if (target.id === 'themeSelect') {
      settings.theme = target.value;
      applyTheme();
      saveSettings();
    } else if (target.id === 'accentToggle') {
      settings.dynamicAccent = target.checked;
      saveSettings();
      applyAccentFromArtwork(player.current);
    }
  });

  player.addEventListener('track', () => {
    state.rate = 1;
    player.setPlaybackRate(1);
    $('#nowRate').textContent = '1×';
    applyAccentFromArtwork(player.current);
    render();
  });

  player.addEventListener('state', () => {
    syncMini();
    syncNow();
    syncLibraryPlaybackControls();
    applyPendingUpdate();
    $$('.row[data-id]').forEach((row) => {
      row.classList.toggle('is-current', Boolean(player.current && row.dataset.id === player.current.id));
    });
  });

  player.addEventListener('mode', () => {
    syncModeButtons();
    syncSleepHint();
  });

  player.addEventListener('time', (event) => {
    const { currentTime, duration } = event.detail;
    const percent = duration ? (currentTime / duration) * 100 : 0;
    $('#miniProgress').style.width = `${percent}%`;

    if (!$('#nowSheet').hidden) {
      if (!seeking) $('#nowSeek').value = String(duration ? Math.round((currentTime / duration) * 1000) : 0);
      $('#nowTime').textContent = fmtTime(currentTime);
      $('#nowDur').textContent = fmtTime(duration);
    }
  });

  player.addEventListener('error', (event) => {
    toast(event.detail && event.detail.message ? event.detail.message : 'Ошибка воспроизведения');
  });

  player.addEventListener('sleep', () => syncSleepHint());

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeSheet('actionSheet');
      closeSheet('eqSheet');
      if (!$('#nowSheet').hidden) closeSheet('nowSheet');
    }
  });

  window.addEventListener('pagehide', () => closeSheet('actionSheet'));
}

/* ------------------------------- Старт ------------------------------- */

async function init() {
  applyTheme();
  const systemColorScheme = window.matchMedia('(prefers-color-scheme: dark)');
  const syncSystemTheme = () => {
    if (settings.theme !== 'auto') return;
    applyTheme();
    // Превью тем показывают светлый или тёмный вариант — обновляем экран настроек.
    if (state.view === 'settings') render();
  };
  if (systemColorScheme.addEventListener) systemColorScheme.addEventListener('change', syncSystemTheme);
  else if (systemColorScheme.addListener) systemColorScheme.addListener(syncSystemTheme);
  paintIcons();
  buildEq();
  bindEvents();
  collectEqMeters();

  try {
    state.tracks = await db.allTracks();
    state.playlists = await db.allPlaylists();
  } catch (error) {
    console.warn(error);
    toast('Не удалось открыть хранилище браузера');
  }

  render();

  checkUpdates(false);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    applyPendingUpdate();
    if (Date.now() - lastUpdateCheck > UPDATE_CHECK_EVERY_MS) checkUpdates(false);
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {
        /* офлайн-режим доступен и без установки service worker на localhost */
      });
    });
  }
}

init();
