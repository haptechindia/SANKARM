/**
 * IndexedDB storage layer for My Card Tracker.
 * All data stays strictly on the device.
 */

const DB_NAME = 'my-card-tracker-db';
const DB_VERSION = 1;
const STORES = ['cards', 'purchases', 'payments', 'statements', 'meta'];

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('cards')) {
        db.createObjectStore('cards', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('purchases')) {
        const store = db.createObjectStore('purchases', { keyPath: 'id' });
        store.createIndex('cardId', 'cardId', { unique: false });
        store.createIndex('date', 'date', { unique: false });
      }
      if (!db.objectStoreNames.contains('payments')) {
        const store = db.createObjectStore('payments', { keyPath: 'id' });
        store.createIndex('cardId', 'cardId', { unique: false });
        store.createIndex('date', 'date', { unique: false });
      }
      if (!db.objectStoreNames.contains('statements')) {
        const store = db.createObjectStore('statements', { keyPath: 'id' });
        store.createIndex('cardId', 'cardId', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
  return dbPromise;
}

export async function getAll(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function getByKey(storeName, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function putItem(storeName, item) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.put(item);
    req.onsuccess = () => resolve(item);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteItem(storeName, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function getMeta(key, fallback = null) {
  const record = await getByKey('meta', key);
  return record ? record.value : fallback;
}

export async function setMeta(key, value) {
  return putItem('meta', { key, value });
}

export async function loadAllData() {
  const [cards, purchases, payments, statements] = await Promise.all([
    getAll('cards'),
    getAll('purchases'),
    getAll('payments'),
    getAll('statements')
  ]);
  return { cards, purchases, payments, statements };
}

export async function replaceAllData({ cards = [], purchases = [], payments = [], statements = [] }) {
  const db = await openDB();
  const dataStores = ['cards', 'purchases', 'payments', 'statements'];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(dataStores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);

    const putAll = (storeName, items) => {
      const store = tx.objectStore(storeName);
      store.clear();
      for (const item of items) {
        store.put(item);
      }
    };

    putAll('cards', cards);
    putAll('purchases', purchases);
    putAll('payments', payments);
    putAll('statements', statements);
  });
}

export async function deleteCardCascade(cardId) {
  const db = await openDB();
  const [purchases, payments, statements] = await Promise.all([
    getAll('purchases'),
    getAll('payments'),
    getAll('statements')
  ]);

  return new Promise((resolve, reject) => {
    const tx = db.transaction(['cards', 'purchases', 'payments', 'statements'], 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);

    tx.objectStore('cards').delete(cardId);
    for (const p of purchases) {
      if (p.cardId === cardId) tx.objectStore('purchases').delete(p.id);
    }
    for (const p of payments) {
      if (p.cardId === cardId) tx.objectStore('payments').delete(p.id);
    }
    for (const s of statements) {
      if (s.cardId === cardId) tx.objectStore('statements').delete(s.id);
    }
  });
}

export function generateId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}
