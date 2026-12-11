// Проверка обновлений: сравниваем APP_VERSION с version.json, который публикуется
// вместе с приложением из репозитория (GitHub Pages).

import { APP_VERSION } from './version.js';

const UPDATE_MARK_KEY = 'mp:update-applied';

function parts(version) {
  return String(version)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

export function isNewer(latest, current) {
  const a = parts(latest);
  const b = parts(current);
  for (let i = 0; i < 3; i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

// Возвращает { ok, latest }: ok — удалось ли проверить, latest — новая версия или null.
export async function checkForUpdate() {
  try {
    // Метка времени обходит кэш CDN, а service worker не отдаёт version.json из кэша.
    const response = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) return { ok: false, latest: null };
    const data = await response.json();
    const latest = data && typeof data.version === 'string' ? data.version : null;
    return { ok: true, latest: latest && isNewer(latest, APP_VERSION) ? latest : null };
  } catch {
    return { ok: false, latest: null };
  }
}

// Перезагружает приложение на новую версию. Возвращает false, если уже перезагружались ради неё:
// тогда CDN или браузер отдают старые файлы, и бесконечной перезагрузки быть не должно.
export function applyUpdate(latest) {
  if (sessionStorage.getItem(UPDATE_MARK_KEY) === latest) return false;
  sessionStorage.setItem(UPDATE_MARK_KEY, latest);
  location.reload();
  return true;
}
