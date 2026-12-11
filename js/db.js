// Слой хранения: IndexedDB для треков, самих аудиофайлов, обложек и плейлистов.
// Аудиофайлы лежат как Blob — браузер отдаёт их офлайн, без сети.

const DB_NAME = 'music-player';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains('tracks')) {
        const tracks = db.createObjectStore('tracks', { keyPath: 'id' });
        tracks.createIndex('addedAt', 'addedAt');
        tracks.createIndex('key', 'key', { unique: false });
      }
      if (!db.objectStoreNames.contains('blobs')) {
        db.createObjectStore('blobs');
      }
      if (!db.objectStoreNames.contains('playlists')) {
        db.createObjectStore('playlists', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta');
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('База открыта в другой вкладке браузера'));
  });

  dbPromise.catch(() => {
    dbPromise = null;
  });

  return dbPromise;
}

function ask(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function finished(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Транзакция отменена'));
  });
}

export async function allTracks() {
  const db = await openDB();
  const store = db.transaction('tracks').objectStore('tracks');
  const tracks = await ask(store.getAll());
  return tracks.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
}

export async function putTrack(track) {
  const db = await openDB();
  const transaction = db.transaction('tracks', 'readwrite');
  transaction.objectStore('tracks').put(track);
  return finished(transaction);
}

export async function putTracks(tracks) {
  if (!tracks.length) return;
  const db = await openDB();
  const transaction = db.transaction('tracks', 'readwrite');
  const store = transaction.objectStore('tracks');
  for (const track of tracks) store.put(track);
  return finished(transaction);
}

export async function removeTracks(ids) {
  if (!ids.length) return;
  const db = await openDB();
  const transaction = db.transaction(['tracks', 'blobs'], 'readwrite');
  const tracks = transaction.objectStore('tracks');
  const blobs = transaction.objectStore('blobs');

  for (const id of ids) {
    tracks.delete(id);
    blobs.delete(id);
    blobs.delete(`${id}:art`);
  }

  return finished(transaction);
}

export async function getBlob(key) {
  if (!key) return null;
  const db = await openDB();
  return ask(db.transaction('blobs').objectStore('blobs').get(key));
}

export async function putBlob(key, blob) {
  const db = await openDB();
  const transaction = db.transaction('blobs', 'readwrite');
  transaction.objectStore('blobs').put(blob, key);
  return finished(transaction);
}

export async function allPlaylists() {
  const db = await openDB();
  return ask(db.transaction('playlists').objectStore('playlists').getAll());
}

export async function putPlaylist(playlist) {
  const db = await openDB();
  const transaction = db.transaction('playlists', 'readwrite');
  transaction.objectStore('playlists').put(playlist);
  return finished(transaction);
}

export async function deletePlaylist(id) {
  const db = await openDB();
  const transaction = db.transaction('playlists', 'readwrite');
  transaction.objectStore('playlists').delete(id);
  return finished(transaction);
}

export async function storageEstimate() {
  if (!navigator.storage || !navigator.storage.estimate) return null;
  try {
    return await navigator.storage.estimate();
  } catch {
    return null;
  }
}

export async function isPersisted() {
  if (!navigator.storage || !navigator.storage.persisted) return false;
  try {
    return await navigator.storage.persisted();
  } catch {
    return false;
  }
}

export async function requestPersistence() {
  if (!navigator.storage || !navigator.storage.persist) return false;
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
