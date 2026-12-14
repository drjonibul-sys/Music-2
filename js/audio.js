// Аудиодвижок: две «деки» <audio> → Preamp → 10 полос эквалайзера → громкость → выход.
// Две деки нужны для перехода без паузы между треками: следующая уже загружена и стартует
// за мгновение до конца текущей, громкость перекрёстно меняется за 140 мс.
// Управление с экрана блокировки идёт через MediaSession API.

import { getBlob } from './db.js';

export const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const EQ_BANDS = [
  { freq: 32, label: '32' },
  { freq: 64, label: '64' },
  { freq: 125, label: '125' },
  { freq: 250, label: '250' },
  { freq: 500, label: '500' },
  { freq: 1000, label: '1K' },
  { freq: 2000, label: '2K' },
  { freq: 4000, label: '4K' },
  { freq: 8000, label: '8K' },
  { freq: 16000, label: '16K' },
];

export const EQ_PRESETS = {
  'Плоский': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Рок': [4.5, 3.5, 2, 0.5, -1, -1.5, -0.5, 1.5, 3, 4],
  'Поп': [-1, 0.5, 2, 3, 2.5, 0.5, -0.5, -0.5, 0.5, 1],
  'Джаз': [3, 2, 1, 2, -1, -1, 0, 1, 2, 3],
  'Классика': [2.5, 2, 1.5, 0.5, -1, -1, 0, 1.5, 2.5, 3],
  'Bass Boost': [7, 6, 4.5, 2, 0, 0, 0, 0, 0, 0],
  'Вокал': [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1],
  'Электроника': [5, 4, 1, 0, -1, 1, 2, 3, 4, 4.5],
  'Ночной': [2, 1, 0, -0.5, -1, -2, -3.5, -4.5, -5, -6],
  'Наушники': [-3, -2, -1, 0.5, 1.5, 2, 2.5, 2, 1, 0],
};

const CROSSFADE = 0.14; // секунды
const SLEEP_FADE_MS = 4000;
// Спектр для фонового эквалайзера: до 14 кГц (выше у MP3 почти нет энергии) и
// диапазон громкости в дБ — байтовые данные упирались в потолок и все полоски «залипали».
const SPECTRUM_TOP_HZ = 14000;
const SPECTRUM_FLOOR_DB = -70;
const SPECTRUM_CEIL_DB = -10;

export class Player extends EventTarget {
  constructor() {
    super();

    this.queue = [];
    this.index = -1;
    this.repeat = 'off'; // off | all | one
    this.shuffle = false;
    this.gapless = true;
    this.history = [];
    this.shuffleBag = [];

    this.volume = 0.85;
    this.eqEnabled = true;
    this.bandGains = new Array(EQ_FREQS.length).fill(0);
    this.preampDb = 0;

    this.context = null;
    this.analyser = null;
    this.levelBuffer = null;
    this.preampNode = null;
    this.bandNodes = [];
    this.volumeNode = null;
    this.decks = null;
    this.active = 0;

    this.readyStandby = -1;
    this.transitioning = false;

    this.artUrl = null;
    this.sleepTimerId = null;
    this.sleepEndsAt = 0;
  }

  /* ------------------------------ Состояние ------------------------------ */

  get current() {
    return this.queue[this.index] || null;
  }

  get deck() {
    return this.decks ? this.decks[this.active] : null;
  }

  get duration() {
    const deck = this.deck;
    return deck && Number.isFinite(deck.el.duration) ? deck.el.duration : 0;
  }

  get time() {
    const deck = this.deck;
    return deck ? deck.el.currentTime || 0 : 0;
  }

  get playing() {
    const deck = this.deck;
    return Boolean(deck) && !deck.el.paused && !deck.el.ended;
  }

  _emit(name, detail) {
    if (name === 'state' && 'mediaSession' in navigator) {
      // iOS показывает на экране блокировки кнопку «играть/пауза» по этому полю
      navigator.mediaSession.playbackState = detail.playing ? 'playing' : 'paused';
    }
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  _emitTime() {
    this._emit('time', { currentTime: this.time, duration: this.duration });
  }

  /* ------------------------------ Граф звука ------------------------------ */

  async ensureGraph() {
    if (this.context) {
      await this._resumeContext();
      return;
    }

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    this.context = new AudioContextClass({ latencyHint: 'playback' });
    // iOS приостанавливает или прерывает звук (звонок, автомобиль, фон). Пока контекст
    // не работает, аудиоэлементы играют в обход Web Audio и эквалайзер не действует.
    this.context.addEventListener('statechange', () => this._onContextState());
    this._watchContextWakeUp();

    // Safari 16.4+: тип «воспроизведение» держит сессию, когда звук уходит в автомобиль
    // или приложение — в фон, иначе система глушит Web Audio.
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch {
      /* нет API — работает как раньше */
    }

    this.preampNode = this.context.createGain();
    this.preampNode.gain.value = this._preampValue();

    this.bandNodes = EQ_FREQS.map((freq, i) => {
      const node = this.context.createBiquadFilter();
      node.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      node.frequency.value = freq;
      node.Q.value = 1;
      node.gain.value = this.eqEnabled ? this.bandGains[i] : 0;
      return node;
    });

    let node = this.preampNode;
    for (const band of this.bandNodes) {
      node.connect(band);
      node = band;
    }

    this.volumeNode = this.context.createGain();
    this.volumeNode.gain.value = this.volume;
    node.connect(this.volumeNode);

    // Анализатор в конце цепочки: звук он не меняет, но даёт реальный спектр трека.
    // 512 бинов (≈ 43 Гц при 44,1 кГц) — хватает, чтобы полоски фона различали частоты.
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.75;
    this.volumeNode.connect(this.analyser);
    this.analyser.connect(this.context.destination);

    try {
      this.decks = [0, 1].map((deckIndex) => {
        const element = document.createElement('audio');
        element.preload = 'auto';
        element.setAttribute('playsinline', '');
        const source = this.context.createMediaElementSource(element);
        const gain = this.context.createGain();
        gain.gain.value = 0;
        source.connect(gain);
        gain.connect(this.preampNode);
        this._bindDeck(element, deckIndex);
        return { el: element, source, gain, url: null };
      });
    } catch {
      this.decks = null;
      this._emit('error', { message: 'Браузер не разрешил обработку звука' });
      return;
    }

    await this._resumeContext();
  }

  _contextRunning() {
    return !this.context || this.context.state === 'running';
  }

  // Возобновляем контекст, но не ждём дольше секунды: resume() на iOS может зависнуть.
  async _resumeContext() {
    if (!this.context || this.context.state === 'running' || this.context.state === 'closed') return;
    try {
      await Promise.race([this.context.resume(), new Promise((resolve) => setTimeout(resolve, 1000))]);
    } catch {
      /* iOS может отказать без жеста пользователя — повторим при следующем нажатии */
    }
  }

  // Просыпаемся, когда приложение снова на экране: в фоне и в автомобиле iOS
  // приостанавливает контекст, и без него эквалайзер не действует.
  _watchContextWakeUp() {
    const wake = () => this._resumeContext();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) wake();
    });
    window.addEventListener('pageshow', wake);
    window.addEventListener('focus', wake);
  }

  _onContextState() {
    if (!this.context) return;
    if (this.context.state === 'running') {
      this._applyGraphValues();
      return;
    }
    this._resumeContext();
  }

  // После возврата контекста заново применяем громкость, Preamp и полосы.
  _applyGraphValues() {
    if (!this.context) return;
    this._applyBands();
    const now = this.context.currentTime;
    if (this.preampNode) this.preampNode.gain.setTargetAtTime(this._preampValue(), now, 0.02);
    if (this.volumeNode) this.volumeNode.gain.setTargetAtTime(this.volume, now, 0.02);
  }

  hasAnalyser() {
    return Boolean(this.analyser);
  }

  // Реальный спектр трека для фонового эквалайзера: count значений от 0 до 1.
  levels(count) {
    if (!this.analyser || !count) return null;

    const bins = this.analyser.frequencyBinCount;
    if (!this.levelBuffer || this.levelBuffer.length !== bins) {
      this.levelBuffer = new Float32Array(bins);
    }
    this.analyser.getFloatFrequencyData(this.levelBuffer);

    const sampleRate = this.context && this.context.sampleRate ? this.context.sampleRate : 44100;
    const top = Math.min(bins - 1, Math.round((bins * SPECTRUM_TOP_HZ) / (sampleRate / 2)));

    const levels = new Array(count).fill(0);
    let previous = -1;
    for (let bar = 0; bar < count; bar += 1) {
      // Низким частотам достаётся больше полос: раскладка по логарифму.
      const last = Math.max(previous + 1, Math.round(top * Math.pow((bar + 1) / count, 1.25)) - 1);
      const end = Math.min(last, top);
      let sum = 0;
      let peak = SPECTRUM_FLOOR_DB;
      let used = 0;
      for (let bin = previous + 1; bin <= end; bin += 1) {
        const db = this.levelBuffer[bin];
        if (!Number.isFinite(db)) continue;
        if (db > peak) peak = db;
        sum += Math.pow(10, db / 20);
        used += 1;
      }

      // Средний уровень полосы и её пик: слышны и удары, и общая громкость.
      const average = used ? 20 * Math.log10(Math.max(sum / used, 1e-6)) : SPECTRUM_FLOOR_DB;
      const db = average * 0.6 + peak * 0.4;
      const range = SPECTRUM_CEIL_DB - SPECTRUM_FLOOR_DB;
      levels[bar] = Math.max(0, Math.min(1, (db - SPECTRUM_FLOOR_DB) / range));
      previous = last;
    }

    return levels;
  }

  _bindDeck(element, deckIndex) {
    element.addEventListener('timeupdate', () => {
      if (deckIndex !== this.active) return;
      this._emitTime();

      if (
        this.gapless &&
        !this.transitioning &&
        this.readyStandby === this._peekNextIndex() &&
        this.duration - this.time <= 0.25 &&
        !element.paused
      ) {
        this._startGapless();
      }
    });

    element.addEventListener('loadedmetadata', () => {
      if (deckIndex === this.active) this._emitTime();
    });

    element.addEventListener('durationchange', () => {
      if (deckIndex === this.active) this._emitTime();
    });

    element.addEventListener('ended', () => {
      if (deckIndex === this.active) this._onEnded();
    });

    element.addEventListener('play', () => {
      // Звук мог включиться с экрана блокировки или из автомобиля — возвращаем Web Audio.
      this._resumeContext();
      if (deckIndex === this.active) this._emit('state', { playing: true });
    });

    element.addEventListener('pause', () => {
      if (deckIndex === this.active) this._emit('state', { playing: false });
    });

    element.addEventListener('error', () => {
      if (deckIndex === this.active) {
        this._emit('error', { message: 'Этот файл браузер не смог воспроизвести' });
      }
    });
  }

  _preampValue() {
    return Math.pow(10, this.preampDb / 20);
  }

  setVolume(value) {
    this.volume = Math.min(1, Math.max(0, value));
    if (this.volumeNode) {
      this.volumeNode.gain.setTargetAtTime(this.volume, this.context.currentTime, 0.02);
    }
    this._emit('volume', { volume: this.volume });
  }

  setEqEnabled(enabled) {
    this.eqEnabled = enabled;
    this._applyBands();
  }

  setPreamp(db) {
    this.preampDb = db;
    if (this.preampNode) {
      this.preampNode.gain.setTargetAtTime(this._preampValue(), this.context.currentTime, 0.02);
    }
  }

  setBand(index, gain) {
    if (index < 0 || index >= this.bandGains.length) return;
    this.bandGains[index] = gain;
    this._applyBands();
  }

  setBands(gains) {
    this.bandGains = gains.slice(0, EQ_FREQS.length);
    while (this.bandGains.length < EQ_FREQS.length) this.bandGains.push(0);
    this._applyBands();
  }

  _applyBands() {
    if (!this.context) return;
    this.bandNodes.forEach((node, i) => {
      const gain = this.eqEnabled ? this.bandGains[i] : 0;
      node.gain.setTargetAtTime(gain, this.context.currentTime, 0.02);
    });
  }

  setGapless(enabled) {
    this.gapless = Boolean(enabled);
    if (!this.gapless) {
      this.readyStandby = -1;
      if (this.decks) {
        const standby = this.decks[1 - this.active];
        standby.el.pause();
        if (standby.url) {
          URL.revokeObjectURL(standby.url);
          standby.url = null;
        }
        standby.el.removeAttribute('src');
      }
    } else if (this.current) {
      this._preloadNext();
    }
  }

  /* ------------------------------ Очередь ------------------------------ */

  async playQueue(tracks, startIndex = 0) {
    if (!tracks.length) return;

    this.queue = tracks.slice();
    this.index = Math.max(0, Math.min(startIndex, this.queue.length - 1));
    this.history = [];
    this.shuffleBag = [];

    await this.ensureGraph();
    if (!this.decks) return;

    this._resetDecks();
    this._emit('queue', { queue: this.queue, index: this.index });
    await this._loadActive();
    this._preloadNext();
  }

  _resetDecks() {
    if (!this.decks) return;
    for (const deck of this.decks) {
      deck.el.pause();
      if (deck.url) {
        URL.revokeObjectURL(deck.url);
        deck.url = null;
      }
      deck.el.removeAttribute('src');
      deck.gain.gain.value = 0;
    }
    this.readyStandby = -1;
    this.transitioning = false;
  }

  async _loadActive() {
    const track = this.current;
    if (!track || !this.decks) return;

    let blob;
    try {
      blob = await getBlob(track.blobKey || track.id);
    } catch {
      blob = null;
    }

    if (!blob) {
      this._emit('error', { message: 'Файл не найден в памяти устройства' });
      return;
    }

    const deck = this.decks[this.active];
    if (deck.url) URL.revokeObjectURL(deck.url);
    deck.url = URL.createObjectURL(blob);
    deck.el.src = deck.url;
    deck.el.currentTime = 0;
    deck.gain.gain.value = 1;

    this._emit('track', { track });
    this._updateMediaSession(track);
    await this.play();
  }

  async play() {
    try {
      if (!this.decks) await this.ensureGraph();
      if (!this.decks) return;
      const deck = this.decks[this.active];
      if (!this.transitioning) deck.gain.gain.value = 1;
      // Оба вызова идут в одном жесте пользователя и не ждут друг друга: звук стартует сразу,
      // интерфейс обновляется без ожидания возобновления контекста.
      const resumed = this._resumeContext();
      await deck.el.play();
      this._emit('state', { playing: true });
      resumed.then(() => {
        if (!this._contextRunning()) {
          this._emit('error', { message: 'Система приостановила звук: нажмите «Играть» ещё раз' });
        }
      });
    } catch {
      this._emit('error', { message: 'Не удалось начать воспроизведение: нажмите ещё раз' });
    }
  }

  pause() {
    if (!this.decks) return;
    for (const deck of this.decks) deck.el.pause();
  }

  async toggle() {
    if (!this.current) return;
    // Если система заглушила звук, а элемент ещё «играет», кнопка должна возобновить, а не паузить
    if (this.playing && this._contextRunning()) this.pause();
    else await this.play();
  }

  seek(time) {
    if (!this.decks || !Number.isFinite(time)) return;
    this.decks[this.active].el.currentTime = Math.max(0, time);
    this._emitTime();
  }

  seekBy(delta) {
    this.seek(this.time + delta);
  }

  stop() {
    if (this.decks) {
      for (const deck of this.decks) deck.el.pause();
    }
    this.queue = [];
    this.index = -1;
    this.readyStandby = -1;
    this._emit('queue', { queue: [], index: -1 });
    this._emit('state', { playing: false });
  }

  setRepeat(mode) {
    this.repeat = ['off', 'all', 'one'].includes(mode) ? mode : 'off';
    this._emit('mode', { repeat: this.repeat, shuffle: this.shuffle });
  }

  setShuffle(enabled) {
    this.shuffle = Boolean(enabled);
    this.shuffleBag = [];
    this._emit('mode', { repeat: this.repeat, shuffle: this.shuffle });
  }

  _shuffleNextIndex() {
    if (!this.shuffleBag || !this.shuffleBag.length) {
      const bag = [];
      for (let i = 0; i < this.queue.length; i += 1) if (i !== this.index) bag.push(i);
      for (let i = bag.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
      this.shuffleBag = bag;
    }
    return this.shuffleBag.pop();
  }

  _peekNextIndex() {
    if (!this.queue.length || this.shuffle) return -1;

    let i = this.index + 1;
    if (i >= this.queue.length) {
      if (this.repeat !== 'all') return -1;
      i = 0;
    }
    if (i === this.index) return -1;
    return i;
  }

  async _preloadNext() {
    const nextIndex = this._peekNextIndex();
    if (!this.gapless || nextIndex < 0 || !this.decks) {
      this.readyStandby = -1;
      return;
    }

    const track = this.queue[nextIndex];
    let blob;
    try {
      blob = await getBlob(track.blobKey || track.id);
    } catch {
      blob = null;
    }
    if (!blob) return;

    const deck = this.decks[1 - this.active];
    if (deck.url) URL.revokeObjectURL(deck.url);
    deck.url = URL.createObjectURL(blob);
    deck.el.src = deck.url;
    deck.gain.gain.value = 0;
    this.readyStandby = nextIndex;
  }

  async _startGapless() {
    if (this.transitioning || !this.decks || this.readyStandby < 0) return;

    const nextIndex = this.readyStandby;
    this.transitioning = true;

    const from = this.decks[this.active];
    const to = this.decks[1 - this.active];

    try {
      await to.el.play();
    } catch {
      this.transitioning = false;
      this.readyStandby = -1;
      return;
    }

    if (this.readyStandby !== nextIndex) {
      to.el.pause();
      this.transitioning = false;
      return;
    }

    const now = this.context.currentTime;
    to.gain.gain.cancelScheduledValues(now);
    to.gain.gain.setValueAtTime(0, now);
    to.gain.gain.linearRampToValueAtTime(1, now + CROSSFADE);

    from.gain.gain.cancelScheduledValues(now);
    from.gain.gain.setValueAtTime(1, now);
    from.gain.gain.linearRampToValueAtTime(0, now + CROSSFADE);

    this.history.push(this.index);
    this.index = nextIndex;
    this.active = 1 - this.active;
    this.readyStandby = -1;

    this._emit('queue', { queue: this.queue, index: this.index });
    this._emit('track', { track: this.current });
    this._emit('state', { playing: true });
    this._updateMediaSession(this.current);

    setTimeout(() => {
      from.el.pause();
      if (from.url) {
        URL.revokeObjectURL(from.url);
        from.url = null;
      }
      from.el.removeAttribute('src');
      from.gain.gain.value = 0;
      this.transitioning = false;
      this._preloadNext();
    }, Math.round(CROSSFADE * 1000) + 140);
  }

  async _onEnded() {
    if (this.transitioning) return;

    if (this.repeat === 'one') {
      this.seek(0);
      await this.play();
      return;
    }

    await this.next(true);
  }

  async next(fromEnded = false) {
    if (!this.queue.length) return;

    if (fromEnded && this.repeat === 'one') {
      this.seek(0);
      await this.play();
      return;
    }

    let target;
    if (this.shuffle) {
      const picked = this._shuffleNextIndex();
      target = picked === undefined ? -1 : picked;
    } else {
      target = this.index + 1;
      if (target >= this.queue.length) target = this.repeat === 'all' ? 0 : -1;
    }

    if (target < 0) {
      this.seek(0);
      // При «повторе одного трека» кнопка «следующий» не должна останавливать музыку.
      if (this.repeat === 'one') await this.play();
      else this.pause();
      this._emitTime();
      return;
    }

    if (this.current) this.history.push(this.index);
    this.index = target;

    await this.ensureGraph();
    if (!this.decks) return;

    this.readyStandby = -1;
    this._emit('queue', { queue: this.queue, index: this.index });
    await this._loadActive();
    this._preloadNext();
  }

  async previous() {
    if (!this.queue.length) return;

    if (this.time > 3) {
      this.seek(0);
      return;
    }

    let target = this.history.pop();
    if (target === undefined) {
      target = this.index > 0 ? this.index - 1 : this.repeat === 'all' ? this.queue.length - 1 : 0;
    }

    await this.ensureGraph();
    if (!this.decks) return;

    this.index = target;
    this._resetDecks();
    this._emit('queue', { queue: this.queue, index: this.index });
    await this._loadActive();
    this._preloadNext();
  }

  setPlaybackRate(rate) {
    if (this.decks) {
      for (const deck of this.decks) deck.el.playbackRate = rate;
    }
    this._emit('rate', { rate });
  }

  /* ------------------------------ Sleep-таймер ------------------------------ */

  setSleepTimer(minutes) {
    this.clearSleepTimer();
    if (!minutes) return;

    this.sleepEndsAt = Date.now() + minutes * 60000;
    this._emit('sleep', { endsAt: this.sleepEndsAt });

    this.sleepTimerId = setTimeout(() => {
      const target = this.volume;

      if (this.volumeNode) {
        this.volumeNode.gain.cancelScheduledValues(this.context.currentTime);
        this.volumeNode.gain.setValueAtTime(this.volume, this.context.currentTime);
        this.volumeNode.gain.linearRampToValueAtTime(0.0001, this.context.currentTime + SLEEP_FADE_MS / 1000);
      }

      setTimeout(() => {
        this.pause();
        if (this.volumeNode) this.volumeNode.gain.setValueAtTime(target, this.context.currentTime);
        this.sleepEndsAt = 0;
        this._emit('sleep', { endsAt: 0 });
      }, SLEEP_FADE_MS);
    }, Math.max(0, minutes * 60000 - SLEEP_FADE_MS));
  }

  clearSleepTimer() {
    if (this.sleepTimerId) clearTimeout(this.sleepTimerId);
    this.sleepTimerId = null;
    this.sleepEndsAt = 0;
    this._emit('sleep', { endsAt: 0 });
  }

  /* ------------------------------ Экран блокировки ------------------------------ */

  async _updateMediaSession(track) {
    if (!('mediaSession' in navigator) || !track) return;

    try {
      if (this.artUrl) {
        URL.revokeObjectURL(this.artUrl);
        this.artUrl = null;
      }

      let artwork = [];
      if (track.artKey) {
        const blob = await getBlob(track.artKey);
        if (blob) {
          this.artUrl = URL.createObjectURL(blob);
          artwork = [{ src: this.artUrl, sizes: '512x512', type: blob.type || 'image/jpeg' }];
        }
      }

      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || 'Без названия',
        artist: track.artist || 'Неизвестный исполнитель',
        album: track.album || '',
        artwork,
      });
    } catch {
      /* MediaMetadata может отсутствовать — плеер продолжит работать */
    }
  }

  bindMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;

    const session = navigator.mediaSession;
    const handlers = {
      play: () => this.play(),
      pause: () => this.pause(),
      stop: () => this.pause(),
      previoustrack: () => this.previous(),
      nexttrack: () => this.next(),
      seekbackward: (details) => this.seekBy(-(details.seekOffset || 10)),
      seekforward: (details) => this.seekBy(details.seekOffset || 10),
      seekto: (details) => this.seek(details.seekTime || 0),
    };

    for (const [action, handler] of Object.entries(handlers)) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        /* часть действий не поддерживается (например, seekto на iOS) */
      }
    }
  }

  updatePositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const duration = this.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;

    try {
      navigator.mediaSession.setPositionState({
        duration,
        position: Math.min(this.time, duration),
        playbackRate: (this.decks && this.decks[this.active].el.playbackRate) || 1,
      });
    } catch {
      /* не критично */
    }
  }
}
