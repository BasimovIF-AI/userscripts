// ==UserScript==
// @name         Google AI Studio: Full-Text Search & Folders
// @namespace    https://github.com/vibe-coding/aistudio-enhancer
// @version      1.10.5
// @description  Полнотекстовый поиск по всем сообщениям (пользователь, ИИ, размышления), иерархические папки диалогов и автоматическая облачная синхронизация в реальном времени через Google Диск
// @author       Senior Software Engineer
// @match        https://aistudio.google.com/*
// @noframes
// @sandbox      JavaScript
// @inject-into  content
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // Prevent execution inside hidden background iframes (e.g. bscframe)
  if (typeof window !== 'undefined' && window.self !== window.top) {
    return;
  }

  const SCRIPT_VERSION = '1.10.5';
  console.log(`[AIS Enhancer] Booting v${SCRIPT_VERSION} (top=${window.self === window.top}, state=${document.readyState})`);
  const DB_NAME = 'AIStudioEnhancedDB';
  const DB_VERSION = 1;
  const RPC_HOST = 'alkalimakersuite-pa.clients6.google.com';
  const RPC_BASE_URL = `https://${RPC_HOST}/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService`;
  const SYNC_PROMPT_TITLE = '[AI Studio Enhancer Sync]';
  const SYNC_PAYLOAD_PREFIX = 'AIS_SYNC_PAYLOAD::';
  const DEFAULT_FOLDER_COLOR = '#1a73e8';
  const SEL_NAV = 'ms-nav-items-main-v2, nav .flat-left-nav, nav';
  const SEL_TABLE = 'table.library-table, table[role="table"]';
  const isLibraryPage = () => window.location.pathname.includes('/library') || window.location.pathname.endsWith('/prompts');
  const isSyncPromptTitle = (title) => !!title && (title === SYNC_PROMPT_TITLE || title.includes('AI Studio Enhancer Sync'));
  const extractPromptId = (href) => {
    const match = String(href || '').match(/\/prompts\/([a-zA-Z0-9_-]+)/);
    return match && match[1] !== 'new_chat' ? match[1] : null;
  };
  const parseRpcJson = (rawText) => JSON.parse(String(rawText || '').replace(/^\)\]\}'/, '').trim());
  const findSearchInput = () =>
    document.querySelector('div.input-container input') || document.querySelector('input[aria-label="Search"]');

  // Access the real window object across sandbox boundaries
  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  // =========================================================================
  // 1. STORAGE & INDEXEDDB ENGINE
  // =========================================================================

  class AISDatabase {
    constructor() {
      this.db = null;
      this.changeVersion = 0;
    }

    async init() {
      if (this.db) return this.db;
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains('prompts')) {
            const promptStore = db.createObjectStore('prompts', { keyPath: 'id' });
            promptStore.createIndex('folderId', 'folderId', { unique: false });
            promptStore.createIndex('updatedAt', 'updatedAt', { unique: false });
            promptStore.createIndex('indexedAt', 'indexedAt', { unique: false });
          }
          if (!db.objectStoreNames.contains('folders')) {
            db.createObjectStore('folders', { keyPath: 'id' });
          }
        };
        req.onsuccess = (e) => {
          this.db = e.target.result;
          resolve(this.db);
        };
        req.onerror = (e) => {
          console.error('[AIS Enhancer] IndexedDB open error:', e);
          reject(e);
        };
      });
    }

    async _withTx(storeNames, mode, executor) {
      await this.init();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(storeNames, mode);
        tx.onerror = () => reject(tx.error);
        executor(tx, resolve, reject);
      });
    }

    async _req(request, fallback = undefined) {
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result ?? fallback);
        request.onerror = () => reject(request.error);
      });
    }

    async getAllPrompts() {
      return this._withTx('prompts', 'readonly', (tx, resolve, reject) => {
        this._req(tx.objectStore('prompts').getAll(), []).then(resolve, reject);
      });
    }

    async getUserPrompts() {
      const prompts = await this.getAllPrompts();
      return prompts.filter((p) => p && p.title !== SYNC_PROMPT_TITLE);
    }

    async getPrompt(id) {
      return this._withTx('prompts', 'readonly', (tx, resolve, reject) => {
        this._req(tx.objectStore('prompts').get(id), null).then(resolve, reject);
      });
    }

    async savePrompt(promptData) {
      return this._withTx('prompts', 'readwrite', (tx, resolve, reject) => {
        const store = tx.objectStore('prompts');
        const getReq = store.get(promptData.id);
        getReq.onsuccess = () => {
          const existing = getReq.result;
          if (existing && existing.folderId && !promptData.folderId) {
            promptData.folderId = existing.folderId;
          }
          // Preserve indexedAt timestamp if present
          if (existing && existing.indexedAt && !promptData.indexedAt) {
            promptData.indexedAt = existing.indexedAt;
          }
          const putReq = store.put(promptData);
          putReq.onsuccess = () => {
            this.changeVersion++;
            resolve(promptData);
          };
          putReq.onerror = () => reject(putReq.error);
        };
        getReq.onerror = () => reject(getReq.error);
      });
    }

    async updatePromptFolder(promptId, folderId) {
      return this._withTx('prompts', 'readwrite', (tx, resolve, reject) => {
        const store = tx.objectStore('prompts');
        const getReq = store.get(promptId);
        getReq.onsuccess = () => {
          const data = getReq.result || {
            id: promptId,
            title: 'Загрузка...',
            messages: [],
            updatedAt: Date.now(),
            indexedAt: 0,
          };
          data.folderId = folderId;
          const putReq = store.put(data);
          putReq.onsuccess = () => {
            this.changeVersion++;
            resolve(true);
          };
          putReq.onerror = () => reject(putReq.error);
        };
        getReq.onerror = () => reject(getReq.error);
      });
    }

    async getAllFolders() {
      return this._withTx('folders', 'readonly', (tx, resolve, reject) => {
        this._req(tx.objectStore('folders').getAll(), []).then(resolve, reject);
      });
    }

    async saveFolder(folder) {
      return this._withTx('folders', 'readwrite', (tx, resolve, reject) => {
        this._req(tx.objectStore('folders').put(folder)).then(() => {
          this.changeVersion++;
          resolve(folder);
        }, reject);
      });
    }

    async deleteFolders(folderIds) {
      const ids = Array.from(new Set(folderIds || []));
      if (ids.length === 0) return true;
      const idSet = new Set(ids);
      return this._withTx(['folders', 'prompts'], 'readwrite', (tx, resolve) => {
        const fStore = tx.objectStore('folders');
        for (const id of ids) {
          fStore.delete(id);
        }
        const pStore = tx.objectStore('prompts');
        const pReq = pStore.getAll();
        pReq.onsuccess = () => {
          const prompts = pReq.result || [];
          for (const p of prompts) {
            if (p.folderId && idSet.has(p.folderId)) {
              p.folderId = null;
              pStore.put(p);
            }
          }
        };
        tx.oncomplete = () => {
          this.changeVersion++;
          resolve(true);
        };
      });
    }

    async deleteFolder(folderId) {
      return this.deleteFolders([folderId]);
    }

    async applyStructureSnapshot(folders, promptFolders = null, promptMetas = null) {
      return this._withTx(['folders', 'prompts'], 'readwrite', (tx, resolve) => {
        const fStore = tx.objectStore('folders');
        for (const f of folders || []) {
          fStore.put({ ...f, parentId: f.parentId || null });
        }

        const hasFolderLinks = promptFolders && typeof promptFolders === 'object';
        const hasMetas = Array.isArray(promptMetas) && promptMetas.length > 0;
        if (hasFolderLinks || hasMetas) {
          const pStore = tx.objectStore('prompts');
          const pReq = pStore.getAll();
          pReq.onsuccess = () => {
            const promptMap = new Map((pReq.result || []).map((p) => [p.id, p]));
            const dirty = new Set();

            if (hasFolderLinks) {
              for (const [pId, fId] of Object.entries(promptFolders)) {
                const existing = promptMap.get(pId) || {
                  id: pId,
                  title: 'Загрузка...',
                  messages: [],
                  updatedAt: Date.now(),
                  indexedAt: 0,
                };
                existing.folderId = fId;
                promptMap.set(pId, existing);
                dirty.add(pId);
              }
            }

            if (hasMetas) {
              for (const p of promptMetas) {
                if (!p || !p.id || !p.folderId) continue;
                const existing = promptMap.get(p.id);
                if (existing && existing.folderId !== p.folderId) {
                  existing.folderId = p.folderId;
                  dirty.add(p.id);
                }
              }
            }

            for (const pId of dirty) {
              pStore.put(promptMap.get(pId));
            }
          };
        }

        tx.oncomplete = () => {
          this.changeVersion++;
          resolve(true);
        };
      });
    }

    async clearAllData() {
      return this._withTx(['prompts', 'folders'], 'readwrite', (tx, resolve) => {
        tx.objectStore('prompts').clear();
        tx.objectStore('folders').clear();
        tx.oncomplete = () => {
          this.changeVersion++;
          resolve(true);
        };
      });
    }
  }

  const db = new AISDatabase();

  // =========================================================================
  // 2. NETWORK INTERCEPTOR & API CLIENT
  // =========================================================================

  class AISApiClient {
    constructor() {
      this.capturedHeaders = null;
      this.knownPrompts = new Map();
      this.isIndexing = false;
      this.stopRequested = false;
      this.loadCachedHeaders();
    }

    loadCachedHeaders() {
      try {
        const cached = localStorage.getItem('AIS_CAPTURED_HEADERS');
        if (cached) {
          this.capturedHeaders = JSON.parse(cached);
        }
      } catch (e) {
        console.warn('[AIS Enhancer] Failed to load cached headers', e);
      }
    }

    saveHeaders(headers) {
      this.capturedHeaders = headers;
      try {
        localStorage.setItem('AIS_CAPTURED_HEADERS', JSON.stringify(headers));
      } catch (e) {}
    }

    learnHeaders(url, headersObj) {
      if (!url.includes(RPC_HOST)) return;

      const KEEP_KEYS = [
        'authorization',
        'x-goog-api-key',
        'x-goog-authuser',
        'x-aistudio-visit-id',
        'x-browser-channel',
        'x-browser-copyright',
        'x-browser-validation',
        'x-browser-year',
        'x-client-data',
        'x-goog-ext-519733851-bin',
        'x-user-agent',
      ];

      const kept = this.capturedHeaders ? { ...this.capturedHeaders } : {};
      for (const [k, v] of Object.entries(headersObj)) {
        const lk = k.toLowerCase();
        if (KEEP_KEYS.includes(lk) && v) {
          kept[lk] = v;
        }
      }

      if (Object.keys(kept).length > 0) {
        this.saveHeaders(kept);
      }
    }

    async executeRpc(method, body) {
      if (!this.capturedHeaders) {
        throw new Error('Сессионные заголовки Google AI Studio еще не захвачены. Пожалуйста, откройте любой диалог или обновите страницу.');
      }

      const url = `${RPC_BASE_URL}/${method}`;
      const headers = {
        'content-type': 'application/json+protobuf',
        'accept': '*/*',
        ...this.capturedHeaders,
      };

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        credentials: 'include',
        mode: 'cors',
      });

      if (!res.ok) {
        const errorText = await res.text().catch(() => '');
        console.error(`[AIS Enhancer] RPC ${method} failed with HTTP ${res.status}:`, errorText);
        throw new Error(`RPC ${method} error: HTTP ${res.status} - ${errorText.slice(0, 150)}`);
      }

      const text = await res.text();
      return parseRpcJson(text);
    }

    async fetchRawPrompt(promptId) {
      return await this.executeRpc('ResolveDriveResource', [promptId]);
    }

    async fetchPromptDetails(promptId) {
      const data = await this.fetchRawPrompt(promptId);
      return AISParser.parseConversation(data);
    }

    async upsertPromptListItems(items) {
      for (const item of items) {
        if (isSyncPromptTitle(item.title)) {
          driveSync.syncPromptId = item.id;
          continue;
        }
        this.knownPrompts.set(item.id, item);
        const existing = await db.getPrompt(item.id);
        if (existing) {
          existing.title = item.title;
          existing.updatedAt = item.updatedAt;
          await db.savePrompt(existing);
        } else {
          await db.savePrompt({
            id: item.id,
            title: item.title,
            folderId: null,
            updatedAt: item.updatedAt,
            messages: [],
            indexedAt: 0,
          });
        }
      }
    }

    async fetchPromptList() {
      const data = await this.executeRpc('ListPrompts', []);
      const items = AISParser.parsePromptList(data);
      await this.upsertPromptListItems(items);
      return items;
    }

    async indexAllPrompts(onProgress) {
      if (this.isIndexing) return;
      this.isIndexing = true;
      this.stopRequested = false;

      try {
        const list = Array.from(this.knownPrompts.values());
        if (list.length === 0) {
          try {
            const fetchedList = await this.fetchPromptList();
            for (const item of fetchedList) {
              if (item.title !== SYNC_PROMPT_TITLE) {
                this.knownPrompts.set(item.id, item);
              }
            }
          } catch (e) {
            console.warn('[AIS Enhancer] Could not fetch prompt list directly:', e);
          }
        }

        const promptsToIndex = Array.from(this.knownPrompts.values()).filter((p) => p.title !== SYNC_PROMPT_TITLE);
        const total = promptsToIndex.length;
        let completed = 0;

        for (const p of promptsToIndex) {
          if (this.stopRequested) break;

          const existing = await db.getPrompt(p.id);

          // Fixed check: if already indexed and prompt hasn't changed, skip!
          if (existing && existing.indexedAt && existing.indexedAt >= (p.updatedAt || 0)) {
            completed++;
            if (onProgress) onProgress({ current: completed, total, currentTitle: p.title });
            continue;
          }

          try {
            const parsed = await this.fetchPromptDetails(p.id);
            if (parsed) {
              if (existing && existing.folderId) {
                parsed.folderId = existing.folderId;
              }
              parsed.indexedAt = Date.now();
              // Check if prompt is empty or structured/non-chat
              if (!parsed.messages || parsed.messages.length === 0) {
                parsed.isNonChat = true;
              }
              await db.savePrompt(parsed);
            } else {
              // Mark empty stub as processed
              await db.savePrompt({
                id: p.id,
                title: p.title,
                folderId: existing?.folderId || null,
                updatedAt: p.updatedAt || Date.now(),
                messages: [],
                indexedAt: Date.now(),
                isNonChat: true,
              });
            }
          } catch (err) {
            console.warn(`[AIS Enhancer] Failed to index prompt ${p.id}:`, err);
            // Even on error, mark indexedAt to prevent endless loop on bad prompts
            await db.savePrompt({
              id: p.id,
              title: p.title,
              folderId: existing?.folderId || null,
              updatedAt: p.updatedAt || Date.now(),
              messages: existing?.messages || [],
              indexedAt: Date.now(),
              error: err.message,
            });
          }

          completed++;
          if (onProgress) onProgress({ current: completed, total, currentTitle: p.title });

          // Polite throttle delay to avoid HTTP 429
          await new Promise((r) => setTimeout(r, 240));
        }

        // Trigger debounced cloud auto-sync if enabled
        driveSync.triggerAutoSync();
      } finally {
        this.isIndexing = false;
        this.stopRequested = false;
      }
    }

    stopIndexing() {
      this.stopRequested = true;
    }
  }

  const apiClient = new AISApiClient();

  // =========================================================================
  // 3. PARSER ENGINE
  // =========================================================================

  class AISParser {
    static isTurn(arr) {
      if (!Array.isArray(arr)) return false;
      return arr.includes('user') || arr.includes('model');
    }

    static findHistoryRecursive(node, depth = 0) {
      if (depth > 5 || !Array.isArray(node)) return null;

      const firstFew = node.slice(0, 5);
      const childrenAreTurns = firstFew.some((c) => Array.isArray(c) && AISParser.isTurn(c));
      if (childrenAreTurns) return node;

      for (const child of node) {
        if (Array.isArray(child)) {
          const res = AISParser.findHistoryRecursive(child, depth + 1);
          if (res) return res;
        }
      }
      return null;
    }

    static extractTextFromTurn(turn) {
      const candidates = [];
      function scan(item, d = 0) {
        if (d > 4) return;
        if (typeof item === 'string' && item.length > 0) {
          if (!['user', 'model', 'function'].includes(item)) {
            candidates.push(item);
          }
        } else if (Array.isArray(item)) {
          item.forEach((sub) => scan(sub, d + 1));
        }
      }
      scan(turn.slice(0, 4));
      return candidates.sort((a, b) => b.length - a.length)[0] || '';
    }

    static isThinkingTurn(turn) {
      return Array.isArray(turn) && turn.length > 19 && turn[19] === 1;
    }

    static isResponseTurn(turn) {
      return Array.isArray(turn) && turn.length > 16 && turn[16] === 1;
    }

    static parseRpcMeta(item) {
      if (!Array.isArray(item) || typeof item[0] !== 'string') return null;
      const id = item[0].split('/').pop() || '';
      if (!id) return null;

      let title = 'Без названия';
      let updatedAt = Date.now();
      const meta = item[4];
      if (Array.isArray(meta)) {
        if (typeof meta[0] === 'string' && meta[0].trim()) {
          title = meta[0].trim();
        }
        if (Array.isArray(meta[4]) && meta[4][0]) {
          const ts = parseInt(meta[4][0][0], 10);
          if (!isNaN(ts) && ts > 0) updatedAt = ts < 1e11 ? ts * 1000 : ts;
        }
      }
      return { id, title, updatedAt };
    }

    static parseConversation(json) {
      try {
        let root = json;
        if (Array.isArray(json) && json.length > 0 && Array.isArray(json[0]) && typeof json[0][0] === 'string' && json[0][0].startsWith('prompts/')) {
          root = json[0];
        } else if (Array.isArray(json) && typeof json[0] === 'string' && json[0].startsWith('prompts/')) {
          root = json;
        }

        const parsedMeta = AISParser.parseRpcMeta(root);
        if (!parsedMeta) return null;
        const { id, title, updatedAt } = parsedMeta;

        const historyArray = AISParser.findHistoryRecursive(root);
        const messages = [];

        if (historyArray) {
          for (const turn of historyArray) {
            if (!Array.isArray(turn)) continue;

            const isUser = turn.includes('user');
            const isModel = turn.includes('model');
            const text = AISParser.extractTextFromTurn(turn);

            if (!text || !text.trim()) continue;

            if (isUser) {
              messages.push({
                role: 'user',
                type: 'user',
                text: text.trim(),
              });
            } else if (isModel) {
              const thinking = AISParser.isThinkingTurn(turn);
              const response = AISParser.isResponseTurn(turn);

              let type = 'model';
              if (thinking && !response) {
                type = 'thought';
              }

              messages.push({
                role: 'model',
                type,
                text: text.trim(),
              });
            }
          }
        }

        return {
          id,
          title,
          updatedAt,
          messages,
          indexedAt: Date.now(),
          isNonChat: messages.length === 0,
        };
      } catch (e) {
        console.error('[AIS Enhancer] Error parsing conversation JSON:', e);
        return null;
      }
    }

    static parsePromptList(json) {
      const items = [];
      try {
        let rawList = json;
        if (Array.isArray(json) && Array.isArray(json[0])) {
          rawList = json[0];
        }

        if (!Array.isArray(rawList)) return items;

        for (const item of rawList) {
          const parsedMeta = AISParser.parseRpcMeta(item);
          if (parsedMeta) items.push(parsedMeta);
        }
      } catch (e) {
        console.error('[AIS Enhancer] Error parsing prompt list:', e);
      }
      return items;
    }

    static unwrapPromptRoot(rawData) {
      if (Array.isArray(rawData) && rawData.length === 1 && Array.isArray(rawData[0])) {
        return rawData[0];
      }
      return rawData;
    }

    static _walkSyncPayload(node, replaceWith = undefined) {
      if (!Array.isArray(node)) return replaceWith !== undefined ? false : null;
      for (let i = 0; i < node.length; i++) {
        const val = node[i];
        if (typeof val === 'string' && val.startsWith(SYNC_PAYLOAD_PREFIX)) {
          if (replaceWith !== undefined) {
            node[i] = replaceWith;
            return true;
          }
          return val;
        }
        if (Array.isArray(val)) {
          const res = AISParser._walkSyncPayload(val, replaceWith);
          if (res) return res;
        }
      }
      return replaceWith !== undefined ? false : null;
    }

    static extractSyncPayloadData(rawData) {
      const root = AISParser.unwrapPromptRoot(rawData);
      const turnText = AISParser._walkSyncPayload(root);
      if (!turnText) {
        return null;
      }
      const jsonStr = decodeURIComponent(turnText.slice(SYNC_PAYLOAD_PREFIX.length));
      return JSON.parse(jsonStr);
    }

    static findAndReplaceSyncPayload(node, newText) {
      if (!node || typeof newText !== 'string') return false;
      // 1. Try to find and replace existing AIS_SYNC_PAYLOAD anywhere in the tree
      if (AISParser._walkSyncPayload(node, newText)) return true;

      // 2. Write strictly into chunk[0] (the text field) of the first user chunk (or first chunk with string text).
      // Never scan nested arrays inside chunks: chunk[32] is google.protobuf.Timestamp create_time ([seconds, nanos]).
      const chunks = AISParser.findHistoryRecursive(node);
      if (Array.isArray(chunks) && chunks.length > 0) {
        const targetChunk =
          chunks.find((c) => Array.isArray(c) && c.includes('user') && typeof c[0] === 'string') ||
          chunks.find((c) => Array.isArray(c) && typeof c[0] === 'string');
        if (targetChunk) {
          targetChunk[0] = newText;
          return true;
        }
      }

      return false;
    }
  }

  // =========================================================================
  // 4. GOOGLE DRIVE SYNC ENGINE (NATIVE MAKER SUITE RPC)
  // =========================================================================

  class AISDriveSync {
    constructor() {
      this.syncPromptId = null;
      this.autoSyncTimer = null;
      this.isSyncing = false;
      this.activeSyncPromise = null;
      this.lastSyncStatus = 'idle'; // 'idle' | 'syncing' | 'saved' | 'error'
    }

    async findSyncPromptId() {
      if (this.syncPromptId) return this.syncPromptId;

      const cachedId = GM_getValue('ais_sync_prompt_id', null);
      if (cachedId) {
        this.syncPromptId = cachedId;
        return cachedId;
      }

      const matchSyncId = (items) => {
        for (const item of items) {
          if (item && isSyncPromptTitle(item.title)) {
            this.syncPromptId = item.id;
            GM_setValue('ais_sync_prompt_id', item.id);
            return item.id;
          }
        }
        return null;
      };

      // 1. Check known prompts in memory
      const fromMemory = matchSyncId(apiClient.knownPrompts.values());
      if (fromMemory) return fromMemory;

      // 2. Fetch list from API
      try {
        const list = await apiClient.fetchPromptList();
        return matchSyncId(list);
      } catch (e) {
        console.warn('[AIS Enhancer] Error finding sync prompt:', e);
      }

      return null;
    }

    async createSyncPrompt(payloadString) {
      console.log('[AIS Enhancer] Creating new sync prompt on Google Drive...');

      const fetchFirstSample = async (ids) => {
        for (const id of ids) {
          if (!id || id === 'new_chat') continue;
          try {
            const raw = await apiClient.fetchRawPrompt(id);
            if (Array.isArray(raw)) return raw;
          } catch (e) {}
        }
        return null;
      };

      // Find any existing prompt to clone its envelope structure
      let samplePrompt = await fetchFirstSample(apiClient.knownPrompts.keys());
      if (!samplePrompt) {
        const allStored = await db.getAllPrompts();
        samplePrompt = await fetchFirstSample(
          allStored.filter((p) => p.title !== SYNC_PROMPT_TITLE).map((p) => p.id)
        );
      }

      if (!samplePrompt) {
        throw new Error('Для создания файла синхронизации нужен хотя бы один сохранённый текстовый диалог в библиотеке.');
      }

      const root = JSON.parse(JSON.stringify(AISParser.unwrapPromptRoot(samplePrompt)));
      root[0] = null; // Unset ID for CreatePrompt
      if (Array.isArray(root[4])) {
        root[4][0] = SYNC_PROMPT_TITLE;
      }
      const injected = AISParser.findAndReplaceSyncPayload(root, payloadString);
      if (!injected) {
        throw new Error('Не удалось найти текстовое поле chunk[0] в шаблоне диалога для создания файла синхронизации.');
      }

      const res = await apiClient.executeRpc('CreatePrompt', [root]);

      let newId = null;
      if (Array.isArray(res) && typeof res[0] === 'string') {
        newId = res[0].split('/').pop();
      } else if (Array.isArray(res) && Array.isArray(res[0]) && typeof res[0][0] === 'string') {
        newId = res[0][0].split('/').pop();
      }

      if (!newId) {
        throw new Error('Не удалось создать файл синхронизации на Google Диске.');
      }

      this.syncPromptId = newId;
      GM_setValue('ais_sync_prompt_id', newId);
      apiClient.knownPrompts.set(newId, { id: newId, title: SYNC_PROMPT_TITLE, updatedAt: Date.now() });
      return newId;
    }

    async updateSyncPrompt(promptId, payloadString) {
      console.log('[AIS Enhancer] Updating sync prompt on Google Drive, ID:', promptId);
      const rawData = await apiClient.fetchRawPrompt(promptId);
      const root = AISParser.unwrapPromptRoot(rawData);

      if (Array.isArray(root[4])) {
        root[4][0] = SYNC_PROMPT_TITLE;
      }

      const injected = AISParser.findAndReplaceSyncPayload(root, payloadString);
      if (!injected) {
        throw new Error('Не удалось найти текстовое поле chunk[0] в файле синхронизации (структура не распознана).');
      }

      await apiClient.executeRpc('UpdatePrompt', [root]);
    }

    // High-Level: Push local database to Google Drive
    async pushToDrive(onStatus = null, isManual = false) {
      if (this.activeSyncPromise) {
        if (onStatus) onStatus('Ожидание завершения текущей синхронизации...');
        return await this.activeSyncPromise;
      }
      this.isSyncing = true;
      this.lastSyncStatus = 'syncing';
      uiManager.updateCloudStatus('☁️ Сохранение в Google Диск...', 'syncing');

      this.activeSyncPromise = (async () => {
        try {
          if (onStatus) onStatus('Сбор локальных данных (папки, привязка диалогов)...');
          if (uiManager.syncPromptsFromDom) {
            await uiManager.syncPromptsFromDom();
          }
          let folders = await db.getAllFolders();
          let prompts = await db.getAllPrompts();

          // Auto-discovery fallback if db is empty
          if (prompts.length === 0 && apiClient.capturedHeaders) {
            try {
              if (onStatus) onStatus('Запрос списка диалогов из Google AI Studio...');
              await apiClient.fetchPromptList();
              prompts = await db.getAllPrompts();
            } catch (e) {
              console.warn('[AIS Enhancer] Failed to fetch prompt list during push:', e);
            }
          }

          const promptFolders = {};
          const promptMetas = [];
          for (const p of prompts) {
            if (p.title === SYNC_PROMPT_TITLE) continue;
            if (p.folderId) {
              promptFolders[p.id] = p.folderId;
            }
            promptMetas.push({
              id: p.id,
              title: p.title || 'Без названия',
              folderId: p.folderId || null,
              updatedAt: p.updatedAt || 0,
            });
          }

          const payload = {
            app: 'AIStudioEnhancedSync',
            version: SCRIPT_VERSION,
            syncTimestamp: Date.now(),
            folders,
            promptFolders,
            prompts: promptMetas,
          };

          const jsonStr = JSON.stringify(payload);
          const encodedData = SYNC_PAYLOAD_PREFIX + encodeURIComponent(jsonStr);

          if (onStatus) onStatus('Поиск файла синхронизации на Google Диске...');
          let syncId = await this.findSyncPromptId();

          if (syncId) {
            if (onStatus) onStatus('Обновление файла на Google Диске...');
            await this.updateSyncPrompt(syncId, encodedData);
          } else {
            if (onStatus) onStatus('Создание файла на Google Диске...');
            syncId = await this.createSyncPrompt(encodedData);
          }

          GM_setValue('ais_last_sync_timestamp', payload.syncTimestamp);
          this.lastSyncStatus = 'saved';
          uiManager.updateCloudStatus('Все изменения сохранены в облаке', 'saved');

          return {
            promptCount: promptMetas.length,
            assignedCount: Object.keys(promptFolders).length,
            folderCount: folders.length,
            syncId,
          };
        } catch (err) {
          this.lastSyncStatus = 'error';
          const msg = err.message || '';
          if (msg.includes('401') || msg.includes('авторизация') || msg.includes('сессионные заголовки') || msg.includes('CREDENTIALS_MISSING')) {
            uiManager.updateCloudStatus('Откройте любой диалог для инициализации синхронизации', 'idle');
          } else {
            uiManager.updateCloudStatus('Ошибка синхронизации', 'error');
          }
          console.warn('[AIS Enhancer] Drive sync error:', err.message);
          if (isManual) {
            throw err;
          }
        } finally {
          this.isSyncing = false;
          this.activeSyncPromise = null;
        }
      })();

      return await this.activeSyncPromise;
    }

    // High-Level: Pull data from Google Drive
    async pullFromDrive(onStatus) {
      if (this.activeSyncPromise) {
        if (onStatus) onStatus('Ожидание завершения текущей синхронизации...');
        return await this.activeSyncPromise;
      }
      this.isSyncing = true;
      this.lastSyncStatus = 'syncing';
      uiManager.updateCloudStatus('☁️ Загрузка из Google Диска...', 'syncing');

      this.activeSyncPromise = (async () => {
        try {
          if (onStatus) onStatus('Поиск файла синхронизации на Google Диске...');
          const syncId = await this.findSyncPromptId();
          if (!syncId) {
            throw new Error(`Файл синхронизации '${SYNC_PROMPT_TITLE}' не найден на Google Диске. Сначала сохраните данные на первом ПК.`);
          }

          if (onStatus) onStatus('Скачивание данных с Google Диска...');
          const rawData = await apiClient.fetchRawPrompt(syncId);
          const data = AISParser.extractSyncPayloadData(rawData);
          if (!data) {
            throw new Error('Файл на Google Диске не содержит корректных данных синхронизации.');
          }

          if (data.app !== 'AIStudioEnhancedSync' || !data.folders) {
            throw new Error('Некорректная структура файла синхронизации Google Диска.');
          }

          if (onStatus) onStatus('Импорт папок и привязок диалогов...');
          await db.applyStructureSnapshot(data.folders, data.promptFolders, data.prompts);

          if (Array.isArray(data.prompts)) {
            for (const p of data.prompts) {
              apiClient.knownPrompts.set(p.id, { id: p.id, title: p.title, updatedAt: p.updatedAt });
            }
          }

          GM_setValue('ais_last_sync_timestamp', data.syncTimestamp || Date.now());
          this.lastSyncStatus = 'saved';
          uiManager.updateCloudStatus('☁️ Все изменения сохранены в облаке', 'saved');
          uiManager.refreshDialogHeader();
          uiManager.refreshFolderCounts();

          return {
            promptCount: Object.keys(data.promptFolders || {}).length || data.prompts?.length || 0,
            folderCount: data.folders?.length || 0,
            syncTimestamp: data.syncTimestamp,
          };
        } catch (err) {
          this.lastSyncStatus = 'error';
          uiManager.updateCloudStatus('☁️ Ошибка синхронизации', 'error');
          throw err;
        } finally {
          this.isSyncing = false;
          this.activeSyncPromise = null;
        }
      })();

      return await this.activeSyncPromise;
    }

    // Schedule debounced auto-sync (Google Sheets mode)
    triggerAutoSync(delayMs = 5000) {
      const autoSyncEnabled = GM_getValue('ais_autosync_cloud', true);
      if (!autoSyncEnabled) return;

      clearTimeout(this.autoSyncTimer);
      uiManager.updateCloudStatus('☁️ Ожидание автосохранения...');

      this.autoSyncTimer = setTimeout(async () => {
        try {
          console.log('[AIS Enhancer] Auto-saving changes to Google Drive...');
          await this.pushToDrive();
        } catch (e) {
          console.warn('[AIS Enhancer] Auto-sync failed:', e);
        }
      }, delayMs);
    }
  }

  const driveSync = new AISDriveSync();

  // =========================================================================
  // 5. NETWORK PROXY & LIVE INCREMENTAL INDEXING
  // =========================================================================

  function setupNetworkInterception() {
    const warnedTags = new Set();
    function warnOnce(tag, err) {
      if (warnedTags.has(tag)) return;
      warnedTags.add(tag);
      console.warn(`[AIS Enhancer] ${tag}:`, err);
    }

    function safeExport(fn, target) {
      if (typeof exportFunction === 'function') {
        try {
          return exportFunction(fn, target, { allowCrossOriginArguments: true });
        } catch (e) {
          warnOnce('exportFunction', e);
          return fn;
        }
      }
      return fn;
    }

    function normalizeHeaders(headers) {
      const normalized = {};
      if (!headers) return normalized;
      try {
        const isHeaders =
          (typeof Headers !== 'undefined' && headers instanceof Headers) ||
          (win.Headers && headers instanceof win.Headers) ||
          typeof headers.forEach === 'function';
        if (isHeaders) {
          headers.forEach((v, k) => {
            if (k && v) normalized[k] = v;
          });
        } else if (Array.isArray(headers) || (win.Array && win.Array.isArray(headers))) {
          for (let i = 0; i < headers.length; i++) {
            const pair = headers[i];
            if (pair && pair.length >= 2) normalized[pair[0]] = pair[1];
          }
        } else if (typeof headers === 'object') {
          Object.assign(normalized, headers);
        }
      } catch (e) {
        warnOnce('normalizeHeaders', e);
      }
      return normalized;
    }

    const xhrMeta = new WeakMap();

    try {
      if (win.fetch) {
        const originalFetch = win.fetch;
        // Keep non-async, avoid raw `arguments`, and export callbacks for Firefox Xray Vision
        const myFetch = function (...args) {
          const resource = args[0];
          const config = args[1];
          let url = '';
          let isRpc = false;

          try {
            url = typeof resource === 'string'
              ? resource
              : (resource && typeof resource === 'object' ? String(resource.url || '') : '');
            isRpc = url.includes(RPC_HOST);

            if (isRpc) {
              const rawHeaders = config?.headers || (resource && typeof resource === 'object' ? resource.headers : null);
              apiClient.learnHeaders(url, normalizeHeaders(rawHeaders));

              // If sync was waiting for session auth, trigger it now
              if (driveSync && driveSync.lastSyncStatus === 'idle') {
                driveSync.triggerAutoSync();
              }
            }
          } catch (e) {
            warnOnce('fetch-pre', e);
          }

          const fetchPromise =
            args.length === 0 ? originalFetch.call(win) :
            args.length === 1 ? originalFetch.call(win, args[0]) :
            originalFetch.call(win, args[0], args[1]);

          if (isRpc && fetchPromise && typeof fetchPromise.then === 'function') {
            try {
              const onResponse = safeExport(function (response) {
                try {
                  const clone = response.clone();
                  const textPromise = clone.text();
                  if (textPromise && typeof textPromise.then === 'function') {
                    textPromise.then(
                      safeExport(function (text) {
                        handleApiResponse(url, text);
                      }, win),
                      safeExport(function () {}, win)
                    );
                  }
                } catch (e) {
                  warnOnce('fetch-clone', e);
                }
              }, win);
              const onReject = safeExport(function () {}, win);
              fetchPromise.then(onResponse, onReject);
            } catch (e) {
              warnOnce('fetch-observe', e);
            }
          }

          return fetchPromise;
        };
        win.fetch = safeExport(myFetch, win);
      }
    } catch (err) {
      console.warn('[AIS Enhancer] Fetch interception setup warning:', err);
    }

    try {
      if (win.XMLHttpRequest && win.XMLHttpRequest.prototype) {
        const originalOpen = win.XMLHttpRequest.prototype.open;
        const originalSetRequestHeader = win.XMLHttpRequest.prototype.setRequestHeader;
        const originalSend = win.XMLHttpRequest.prototype.send;

        const myOpen = function (...args) {
          try {
            const url = args[1];
            xhrMeta.set(this, {
              url: typeof url === 'string' ? url : String(url || ''),
              headers: {},
            });
          } catch (e) {
            warnOnce('xhr-open', e);
          }
          if (args.length <= 2) return originalOpen.call(this, args[0], args[1]);
          if (args.length === 3) return originalOpen.call(this, args[0], args[1], args[2]);
          if (args.length === 4) return originalOpen.call(this, args[0], args[1], args[2], args[3]);
          return originalOpen.call(this, args[0], args[1], args[2], args[3], args[4]);
        };

        const mySetHeader = function (header, value) {
          try {
            const meta = xhrMeta.get(this);
            if (meta && meta.headers) {
              meta.headers[header] = value;
            }
          } catch (e) {
            warnOnce('xhr-header', e);
          }
          return originalSetRequestHeader.call(this, header, value);
        };

        const mySend = function (...args) {
          try {
            const meta = xhrMeta.get(this);
            if (meta && meta.url && meta.url.includes(RPC_HOST)) {
              if (meta.headers) {
                apiClient.learnHeaders(meta.url, meta.headers);
              }
              const reqUrl = meta.url;
              const xhr = this;
              const onLoad = safeExport(function () {
                try {
                  if (xhr.responseText) {
                    handleApiResponse(reqUrl, xhr.responseText);
                  }
                } catch (e) {
                  warnOnce('xhr-load', e);
                }
              }, win);
              this.addEventListener('load', onLoad);
            }
          } catch (e) {
            warnOnce('xhr-send', e);
          }
          return args.length === 0 ? originalSend.call(this) : originalSend.call(this, args[0]);
        };

        win.XMLHttpRequest.prototype.open = safeExport(myOpen, win);
        win.XMLHttpRequest.prototype.setRequestHeader = safeExport(mySetHeader, win);
        win.XMLHttpRequest.prototype.send = safeExport(mySend, win);
      }
    } catch (err) {
      console.warn('[AIS Enhancer] XHR interception setup warning:', err);
    }
  }

  async function handleApiResponse(url, rawText) {
    try {
      const json = parseRpcJson(rawText);

      if (url.includes('ListPrompts')) {
        const prompts = AISParser.parsePromptList(json);
        await apiClient.upsertPromptListItems(prompts);
        uiManager.refreshDialogHeader();
        uiManager.refreshFolderCounts();
      } else if (url.includes('ResolveDriveResource') || url.includes('UpdatePrompt') || url.includes('CreatePrompt')) {
        const parsed = AISParser.parseConversation(json);
        if (parsed && parsed.id) {
          if (isSyncPromptTitle(parsed.title)) {
            driveSync.syncPromptId = parsed.id;
            return;
          }

          apiClient.knownPrompts.set(parsed.id, {
            id: parsed.id,
            title: parsed.title,
            updatedAt: parsed.updatedAt,
          });

          // Live auto-indexing of active chat
          await db.savePrompt(parsed);
          uiManager.refreshDialogHeader();
          uiManager.refreshFolderCounts();

          // Debounced auto-sync to Google Drive (Google Sheets style)
          driveSync.triggerAutoSync(6000);
        }
      }
    } catch (e) {}
  }

  // =========================================================================
  // 6. FULL-TEXT SEARCH ENGINE
  // =========================================================================

  class AISSearchEngine {
    static escapeRegExp(string) {
      return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    static highlightSnippet(text, query, maxSnippetLen = 140) {
      if (!text || !query) return '';
      const lowerText = text.toLowerCase();
      const lowerQuery = query.toLowerCase();
      const idx = lowerText.indexOf(lowerQuery);

      if (idx === -1) {
        return text.length > maxSnippetLen ? text.slice(0, maxSnippetLen) + '...' : text;
      }

      const start = Math.max(0, idx - 45);
      const end = Math.min(text.length, idx + query.length + 95);
      let snippet = text.slice(start, end);

      if (start > 0) snippet = '...' + snippet;
      if (end < text.length) snippet = snippet + '...';

      const regex = new RegExp(`(${AISSearchEngine.escapeRegExp(query)})`, 'gi');
      return snippet
        .split(regex)
        .map((part, idx) =>
          idx % 2 === 1
            ? `<mark class="ais-highlight">${AISFolderManager.escapeHtml(part)}</mark>`
            : AISFolderManager.escapeHtml(part)
        )
        .join('');
    }

    static async search(query, options = {}) {
      const searchUser = options.searchUser !== undefined ? options.searchUser : true;
      const searchModel = options.searchModel !== undefined ? options.searchModel : true;
      const searchThought = options.searchThought !== undefined ? options.searchThought : true;
      const searchTitle = options.searchTitle !== undefined ? options.searchTitle : true;

      const trimmed = query.trim().toLowerCase();
      if (!trimmed) return [];

      const allPrompts = await db.getAllPrompts();
      const results = [];

      for (const prompt of allPrompts) {
        if (prompt.title === SYNC_PROMPT_TITLE) continue;

        const matches = [];
        let hasTitleMatch = false;

        // 1. Title match
        if (searchTitle && prompt.title) {
          if (prompt.title.toLowerCase().includes(trimmed)) {
            hasTitleMatch = true;
            matches.push({
              type: 'title',
              label: 'Заголовок',
              snippet: AISSearchEngine.highlightSnippet(prompt.title, trimmed),
            });
          }
        }

        // 2. Messages match
        if (Array.isArray(prompt.messages)) {
          for (const msg of prompt.messages) {
            let matchesType = false;
            let label = '';

            if (msg.type === 'user' && searchUser) {
              matchesType = true;
              label = 'Пользователь';
            } else if (msg.type === 'model' && searchModel) {
              matchesType = true;
              label = 'Ответ ИИ';
            } else if (msg.type === 'thought' && searchThought) {
              matchesType = true;
              label = 'Размышления ИИ';
            }

            if (matchesType && msg.text && msg.text.toLowerCase().includes(trimmed)) {
              matches.push({
                type: msg.type,
                label,
                snippet: AISSearchEngine.highlightSnippet(msg.text, trimmed),
              });
            }
          }
        }

        if (matches.length > 0) {
          const primary = matches[0];
          let badge = 'Match';
          if (primary.type === 'thought') badge = 'Thinking';
          else if (primary.type === 'model') badge = 'Model Response';
          else if (primary.type === 'user') badge = 'User Prompt';
          else if (primary.type === 'title') badge = 'Chat Title';

          results.push({
            id: prompt.id,
            title: prompt.title || 'Без названия',
            updatedAt: prompt.updatedAt || 0,
            folderId: prompt.folderId,
            matchCount: matches.length,
            hasTitleMatch,
            badge,
            snippet: primary.snippet,
            matches: matches.slice(0, 15),
          });
        }
      }

      results.sort((a, b) => {
        if (a.hasTitleMatch && !b.hasTitleMatch) return -1;
        if (!a.hasTitleMatch && b.hasTitleMatch) return 1;
        if (b.matchCount !== a.matchCount) return b.matchCount - a.matchCount;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

      return results;
    }
  }

  // =========================================================================
  // 7. FOLDER MANAGER ENGINE
  // =========================================================================

  class AISFolderManager {
    static _makeFolder(name, color = DEFAULT_FOLDER_COLOR, parentId = null, ts = Date.now()) {
      return {
        id: 'folder_' + ts + '_' + Math.random().toString(36).substring(2, 7),
        name: name.trim() || 'Новая папка',
        color,
        parentId: parentId || null,
        createdAt: ts,
        order: ts,
      };
    }

    static async _updateFolder(folderId, mutator) {
      const folders = await db.getAllFolders();
      const target = folders.find((f) => f.id === folderId);
      if (target) {
        mutator(target);
        await db.saveFolder(target);
        driveSync.triggerAutoSync();
      }
    }

    static async createFolder(name, color = DEFAULT_FOLDER_COLOR, parentId = null) {
      const folder = this._makeFolder(name, color, parentId);
      await db.saveFolder(folder);
      driveSync.triggerAutoSync();
      return folder;
    }

    static async renameFolder(folderId, newName) {
      await this._updateFolder(folderId, (target) => {
        target.name = newName.trim();
      });
    }

    static async setFolderColor(folderId, color) {
      await this._updateFolder(folderId, (target) => {
        target.color = color.trim();
      });
    }

    static getDescendantFolderIds(folderId, folders) {
      const descendants = new Set();
      function collect(pId) {
        for (const f of folders) {
          if (f.parentId === pId && !descendants.has(f.id)) {
            descendants.add(f.id);
            collect(f.id);
          }
        }
      }
      collect(folderId);
      return descendants;
    }

    static async deleteFolder(folderId) {
      const folders = await db.getAllFolders();
      const descendantIds = this.getDescendantFolderIds(folderId, folders);
      await db.deleteFolders([folderId, ...Array.from(descendantIds)]);
      driveSync.triggerAutoSync();
    }

    static async assignPromptToFolder(promptId, folderId) {
      await db.updatePromptFolder(promptId, folderId);
      driveSync.triggerAutoSync();
    }

    static buildFolderTree(folders, prompts = []) {
      const map = new Map();
      const roots = [];

      // Calculate direct prompt counts per folder
      const directCounts = new Map();
      for (const p of prompts) {
        if (p.folderId) {
          directCounts.set(p.folderId, (directCounts.get(p.folderId) || 0) + 1);
        }
      }

      for (const f of folders) {
        const dCount = directCounts.get(f.id) || 0;
        map.set(f.id, {
          ...f,
          parentId: f.parentId || null,
          children: [],
          directCount: dCount,
          totalCount: dCount,
        });
      }

      for (const node of map.values()) {
        if (node.parentId && map.has(node.parentId)) {
          map.get(node.parentId).children.push(node);
        } else {
          roots.push(node);
        }
      }

      // Calculate recursive total counts including all descendants
      function calculateSubtreeTotal(node) {
        let sum = node.directCount;
        for (const child of node.children) {
          sum += calculateSubtreeTotal(child);
        }
        node.totalCount = sum;
        return sum;
      }

      for (const r of roots) {
        calculateSubtreeTotal(r);
      }

      function sortNodes(nodes) {
        nodes.sort((a, b) => (a.order || 0) - (b.order || 0) || a.name.localeCompare(b.name));
        for (const n of nodes) {
          if (n.children.length > 0) sortNodes(n.children);
        }
      }
      sortNodes(roots);
      return roots;
    }

    static getFlattenedTree(folders) {
      const roots = this.buildFolderTree(folders);
      const result = [];
      function traverse(node, depth = 0) {
        result.push({ ...node, depth });
        for (const child of node.children) {
          traverse(child, depth + 1);
        }
      }
      for (const r of roots) {
        traverse(r, 0);
      }
      return result;
    }

    static getFolderPath(folderId, folders) {
      if (!folderId) return [];
      const map = new Map(folders.map((f) => [f.id, f]));
      const path = [];
      let currentId = folderId;
      const visited = new Set();
      while (currentId && map.has(currentId) && !visited.has(currentId)) {
        visited.add(currentId);
        const f = map.get(currentId);
        path.unshift(f);
        currentId = f.parentId || null;
      }
      return path;
    }

    static async exportStructure() {
      const folders = await db.getAllFolders();
      const prompts = await db.getAllPrompts();
      const promptFolders = {};
      for (const p of prompts) {
        if (p.folderId) {
          promptFolders[p.id] = p.folderId;
        }
      }

      const backup = {
        version: SCRIPT_VERSION,
        exportedAt: new Date().toISOString(),
        folders: folders.map((f) => ({ ...f, parentId: f.parentId || null })),
        promptFolders,
      };

      this.downloadTextFile(
        `aistudio_folders_backup_${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(backup, null, 2),
        'application/json'
      );
    }

    static async importStructure(jsonFile) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = async (e) => {
          try {
            const data = JSON.parse(e.target.result);
            if (!data.folders) throw new Error('Некорректный формат файла резервной копии');

            await db.applyStructureSnapshot(data.folders, data.promptFolders);
            driveSync.triggerAutoSync();
            resolve(true);
          } catch (err) {
            reject(err);
          }
        };
        reader.onerror = () => reject(reader.error);
        reader.readAsText(jsonFile);
      });
    }

    static escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    static getMergedPrompts(dbPrompts) {
      const map = new Map();
      for (const p of dbPrompts || []) {
        if (!p || !p.id || p.title === SYNC_PROMPT_TITLE) continue;
        map.set(p.id, p);
      }
      for (const [id, kp] of apiClient.knownPrompts.entries()) {
        if (!id || !kp || kp.title === SYNC_PROMPT_TITLE) continue;
        if (!map.has(id)) {
          map.set(id, { id, title: kp.title, folderId: null, updatedAt: kp.updatedAt || Date.now(), messages: [], indexedAt: 0 });
        }
      }
      return Array.from(map.values());
    }

    static getUnsortedPrompts(folders, prompts) {
      const folderIds = new Set((folders || []).map((f) => f.id));
      return (prompts || []).filter((p) => p && p.title !== SYNC_PROMPT_TITLE && (!p.folderId || !folderIds.has(p.folderId)));
    }

    static async buildCatalogPrompt({ includeSnippets = true, allowNewFolders = true, snippetLen = 180 } = {}) {
      const folders = await db.getAllFolders();
      const prompts = this.getMergedPrompts(await db.getAllPrompts());
      const unsorted = this.getUnsortedPrompts(folders, prompts);

      const treeRoots = this.buildFolderTree(folders, prompts);
      const flatFolders = [];
      const walk = (node, prefix = '') => {
        const path = prefix ? `${prefix} / ${node.name}` : node.name;
        flatFolders.push({
          id: node.id,
          name: node.name,
          parentId: node.parentId || null,
          path,
          count: node.totalCount || 0,
        });
        for (const child of node.children || []) walk(child, path);
      };
      for (const root of treeRoots) walk(root, '');

      const items = unsorted.map((p) => {
        const entry = {
          id: p.id,
          title: (p.title || 'Без названия').trim(),
        };
        if (includeSnippets && Array.isArray(p.messages) && p.messages.length > 0) {
          const firstUser = p.messages.find((m) => m && m.role === 'user' && m.text) || p.messages.find((m) => m && m.text);
          if (firstUser && firstUser.text) {
            const clean = String(firstUser.text).replace(/\s+/g, ' ').trim();
            if (clean) {
              entry.preview = clean.length > snippetLen ? clean.slice(0, snippetLen) + '...' : clean;
            }
          }
        }
        return entry;
      });

      const newFoldersRule = allowNewFolders
        ? 'Если подходящей папки нет, можно предложить новую в массиве "newFolders" (указав уникальный "tempId", например "new_1", понятное "name" и "parentId" — существующий id, ранее объявленный tempId или null для корня). Не дублируй существующие папки.'
        : 'НЕ создавай новые папки — массив "newFolders" ОБЯЗАТЕЛЬНО должен быть пустым []. Если ни одна существующая папка не подходит, ставь "folderId": null.';

      const promptText = [
        'Ты — ассистент по каталогизации диалогов Google AI Studio.',
        'Распредели ВСЕ перечисленные ниже неотсортированные диалоги по существующей структуре папок.',
        '',
        'ПРАВИЛА ОТВЕТА:',
        '1. Верни ТОЛЬКО валидный JSON (без пояснений до или после JSON).',
        '2. Используй ТОЛЬКО точные id существующих папок из списка ниже. Не придумывай несуществующие id.',
        `3. ${newFoldersRule}`,
        '4. Не переименовывай и не удаляй существующие папки.',
        '5. Каждый promptId из списка неотсортированных диалогов должен встретиться в "assignments" ровно один раз. Если определить тему невозможно, укажи "folderId": null.',
        '',
        'ФОРМАТ ВЫХОДНОГО JSON:',
        '{',
        '  "version": 1,',
        '  "newFolders": [',
        '    { "tempId": "new_1", "name": "Название новой папки", "parentId": "существующий_id_или_tempId_или_null" }',
        '  ],',
        '  "assignments": [',
        '    { "promptId": "id_диалога", "folderId": "существующий_id_или_tempId_или_null" }',
        '  ]',
        '}',
        '',
        `СУЩЕСТВУЮЩАЯ СТРУКТУРА ПАПОК (${flatFolders.length}):`,
        JSON.stringify(flatFolders, null, 2),
        '',
        `НЕОТСОРТИРОВАННЫЕ ДИАЛОГИ (${items.length}):`,
        JSON.stringify(items, null, 2),
      ].join('\n');

      return {
        promptText,
        folderCount: flatFolders.length,
        unsortedCount: items.length,
        charCount: promptText.length,
      };
    }

    static extractJsonPayload(rawText) {
      const cleaned = String(rawText || '').replace(/^\uFEFF/, '').trim();
      if (!cleaned) {
        throw new Error('Ответ пуст. Вставьте текст ответа нейросети или выберите файл (.json / .txt).');
      }

      try {
        return JSON.parse(cleaned);
      } catch (e) {}

      const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fenceMatch && fenceMatch[1]) {
        try {
          return JSON.parse(fenceMatch[1].trim());
        } catch (e) {}
      }

      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        } catch (e) {}
      }

      throw new Error('Не удалось разобрать JSON из ответа. Убедитесь, что нейросеть вернула валидный объект JSON.');
    }

    static parseCatalogResponse(rawText, folders, prompts, { onlyUnsorted = true } = {}) {
      const data = this.extractJsonPayload(rawText);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Ожидается JSON-объект с полем "assignments".');
      }
      if (!Array.isArray(data.assignments)) {
        throw new Error('В JSON отсутствует обязательный массив "assignments".');
      }

      const rawNewFolders = Array.isArray(data.newFolders) ? data.newFolders : [];
      const existingFolderMap = new Map((folders || []).map((f) => [f.id, f]));
      const existingByKey = new Map();
      for (const f of folders || []) {
        const key = `${f.parentId || ''}::${String(f.name || '').trim().toLowerCase()}`;
        existingByKey.set(key, f);
      }
      const promptMap = new Map();
      for (const p of prompts || []) {
        if (p && p.id && p.title !== SYNC_PROMPT_TITLE) promptMap.set(p.id, p);
      }

      const warnings = [];
      const rawTempMap = new Map();
      for (const nf of rawNewFolders) {
        const tempId = typeof nf?.tempId === 'string' ? nf.tempId.trim() : '';
        const name = typeof nf?.name === 'string' ? nf.name.trim() : '';
        const parentId = nf?.parentId === null || nf?.parentId === undefined || nf?.parentId === '' ? null : String(nf.parentId).trim();
        if (!tempId || !name) {
          warnings.push('Пропущена новая папка без tempId или name.');
          continue;
        }
        if (existingFolderMap.has(tempId)) {
          warnings.push(`tempId "${tempId}" совпадает с существующей папкой и пропущен.`);
          continue;
        }
        if (rawTempMap.has(tempId)) {
          warnings.push(`Дублирующийся tempId "${tempId}" пропущен.`);
          continue;
        }
        rawTempMap.set(tempId, { tempId, name, parentId });
      }

      const visiting = new Set();
      const resolvedTemp = new Map(); // tempId -> { kind: 'existing'|'new', id: string, path: string }
      const newFoldersToCreate = [];
      const reusedFolders = [];
      const newByKey = new Map();

      const getExistingPath = (fid) => this.getFolderPath(fid, folders).map((f) => f.name).join(' / ');

      const resolveTemp = (tempId) => {
        if (resolvedTemp.has(tempId)) return resolvedTemp.get(tempId);
        const nf = rawTempMap.get(tempId);
        if (!nf) return null;

        if (visiting.has(tempId)) {
          warnings.push(`Обнаружен цикл parentId для "${nf.name}", папка перенесена в корень.`);
          return null;
        }
        visiting.add(tempId);

        let parentKey = '';
        let parentRef = null;
        let parentPath = '';
        if (nf.parentId) {
          if (existingFolderMap.has(nf.parentId)) {
            parentKey = nf.parentId;
            parentRef = nf.parentId;
            parentPath = getExistingPath(nf.parentId);
          } else if (rawTempMap.has(nf.parentId) && !visiting.has(nf.parentId)) {
            const pRes = resolveTemp(nf.parentId);
            if (pRes) {
              parentKey = pRes.kind === 'existing' ? pRes.id : `temp:${pRes.id}`;
              parentRef = pRes.id;
              parentPath = pRes.path;
            }
          } else {
            if (visiting.has(nf.parentId)) {
              warnings.push(`Обнаружен цикл parentId для "${nf.name}", папка перенесена в корень.`);
            } else {
              warnings.push(`Неизвестный parentId "${nf.parentId}" для "${nf.name}", папка перенесена в корень.`);
            }
          }
        }

        visiting.delete(tempId);

        const dedupKey = `${parentKey}::${nf.name.toLowerCase()}`;
        const existingMatch = (!parentKey.startsWith('temp:')) ? existingByKey.get(dedupKey) : null;
        if (existingMatch) {
          const info = { kind: 'existing', id: existingMatch.id, path: getExistingPath(existingMatch.id) };
          resolvedTemp.set(tempId, info);
          reusedFolders.push({ tempId, existingId: existingMatch.id, name: existingMatch.name, path: info.path });
          return info;
        }

        const newMatch = newByKey.get(dedupKey);
        if (newMatch) {
          const info = { kind: 'new', id: newMatch.tempId, path: newMatch.path };
          resolvedTemp.set(tempId, info);
          reusedFolders.push({ tempId, existingId: newMatch.tempId, name: newMatch.name, path: newMatch.path });
          return info;
        }

        const fullPath = parentPath ? `${parentPath} / ${nf.name}` : nf.name;
        const created = { tempId, name: nf.name, parentId: parentRef, path: fullPath };
        newFoldersToCreate.push(created);
        newByKey.set(dedupKey, created);
        const info = { kind: 'new', id: tempId, path: fullPath };
        resolvedTemp.set(tempId, info);
        return info;
      };

      for (const tempId of rawTempMap.keys()) {
        resolveTemp(tempId);
      }

      const validAssignments = [];
      const seenPrompts = new Set();
      const skipped = {
        unknownPrompt: 0,
        duplicate: 0,
        nullFolder: 0,
        alreadyAssigned: 0,
        unknownFolder: 0,
      };

      for (const item of data.assignments) {
        const promptId = typeof item?.promptId === 'string' ? item.promptId.trim() : '';
        const rawFolderId = item?.folderId === null || item?.folderId === undefined || item?.folderId === ''
          ? null
          : String(item.folderId).trim();

        if (!promptId || !promptMap.has(promptId)) {
          skipped.unknownPrompt++;
          continue;
        }
        if (seenPrompts.has(promptId)) {
          skipped.duplicate++;
          continue;
        }
        seenPrompts.add(promptId);

        const prompt = promptMap.get(promptId);
        if (onlyUnsorted && prompt.folderId && existingFolderMap.has(prompt.folderId)) {
          skipped.alreadyAssigned++;
          continue;
        }

        if (rawFolderId === null) {
          skipped.nullFolder++;
          continue;
        }

        if (existingFolderMap.has(rawFolderId)) {
          validAssignments.push({
            promptId,
            promptTitle: prompt.title || 'Без названия',
            targetId: rawFolderId,
            targetPath: getExistingPath(rawFolderId),
            targetKind: 'existing',
          });
        } else if (resolvedTemp.has(rawFolderId)) {
          const r = resolvedTemp.get(rawFolderId);
          validAssignments.push({
            promptId,
            promptTitle: prompt.title || 'Без названия',
            targetId: r.id,
            targetPath: r.path,
            targetKind: r.kind,
          });
        } else {
          skipped.unknownFolder++;
        }
      }

      const totalSkipped =
        skipped.unknownPrompt +
        skipped.duplicate +
        skipped.nullFolder +
        skipped.alreadyAssigned +
        skipped.unknownFolder;

      return {
        newFoldersToCreate,
        reusedFolders,
        validAssignments,
        skipped,
        totalSkipped,
        warnings,
      };
    }

    static async applyCatalogPlan(plan) {
      if (!plan) throw new Error('План каталогизации отсутствует.');
      const tempToReal = new Map();
      for (const rf of plan.reusedFolders || []) {
        if (rf.tempId && rf.existingId && !tempToReal.has(rf.tempId)) {
          tempToReal.set(rf.tempId, rf.existingId);
        }
      }
      const resolveReal = (id) => {
        let cur = id;
        for (let k = 0; k < 20 && cur && tempToReal.has(cur); k++) {
          const next = tempToReal.get(cur);
          if (next === cur) break;
          cur = next;
        }
        return cur;
      };

      let createdFolders = 0;
      const baseTs = Date.now();
      for (let i = 0; i < (plan.newFoldersToCreate || []).length; i++) {
        const nf = plan.newFoldersToCreate[i];
        const realParentId = nf.parentId ? resolveReal(nf.parentId) : null;
        const folder = this._makeFolder(nf.name, DEFAULT_FOLDER_COLOR, realParentId, baseTs + i);
        await db.saveFolder(folder);
        tempToReal.set(nf.tempId, folder.id);
        createdFolders++;
      }

      let assignedPrompts = 0;
      for (const a of plan.validAssignments || []) {
        const realFolderId = resolveReal(a.targetId);
        if (!realFolderId) continue;
        const existing = await db.getPrompt(a.promptId);
        if (existing) {
          await db.updatePromptFolder(a.promptId, realFolderId);
        } else {
          await db.savePrompt({
            id: a.promptId,
            title: a.promptTitle || 'Без названия',
            folderId: realFolderId,
            updatedAt: Date.now(),
            messages: [],
            indexedAt: 0,
          });
        }
        assignedPrompts++;
      }

      if (createdFolders > 0 || assignedPrompts > 0) {
        driveSync.triggerAutoSync();
      }

      return { createdFolders, assignedPrompts };
    }

    static async copyTextToClipboard(text) {
      let copied = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch (e) {}
      }
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          ta.style.top = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          copied = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch (e) {}
      }
      return copied;
    }

    static downloadTextFile(filename, text, mimeType = 'text/plain;charset=utf-8') {
      const blob = new Blob([text], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }
  }

  // =========================================================================
  // 8. USER INTERFACE & STYLING
  // =========================================================================

  const UI_STYLES = `
    :root, body.ais-theme-light, .ais-theme-light {
      --ais-primary: #1f1f1f;
      --ais-primary-hover: #3c4043;
      --ais-bg: #ffffff;
      --ais-surface: #f8f9fa;
      --ais-border: #dadce0;
      --ais-border-subtle: #e8eaed;
      --ais-border-active: #dadce0;
      --ais-text: #202124;
      --ais-text-primary: #202124;
      --ais-text-secondary: #5f6368;
      --ais-text-disabled: #80868b;
      --ais-bg-hover: rgba(60, 64, 67, 0.08);
      --ais-bg-active: #e8eaed;
      --ais-pill-bg: #f1f3f4;
      --ais-pill-hover-bg: #e8eaed;
      --ais-card-bg: #ffffff;
      --ais-card-shadow: 0 2px 8px rgba(60, 64, 67, 0.2);
      --ais-badge-user: #f1f3f4;
      --ais-badge-user-text: #202124;
      --ais-badge-model: #e8eaed;
      --ais-badge-model-text: #202124;
      --ais-badge-thought: #f1f3f4;
      --ais-badge-thought-text: #5f6368;
      --ais-badge-title: #e8eaed;
      --ais-badge-title-text: #202124;
      --ais-success: #1e8e3e;
    }

    body.dark-theme, html.dark-theme, body[data-theme='dark'], html[data-theme='dark'], body.ais-theme-dark, .ais-theme-dark {
      --ais-primary: #e3e3e3;
      --ais-primary-hover: #ffffff;
      --ais-bg: #202124;
      --ais-surface: #2d2e30;
      --ais-border: #3c4043;
      --ais-border-subtle: rgba(255, 255, 255, 0.06);
      --ais-border-active: rgba(255, 255, 255, 0.25);
      --ais-text: #e8eaed;
      --ais-text-primary: #e8eaed;
      --ais-text-secondary: #9aa0a6;
      --ais-text-disabled: #70757a;
      --ais-bg-hover: rgba(255, 255, 255, 0.08);
      --ais-bg-active: rgba(255, 255, 255, 0.12);
      --ais-pill-bg: #1e1f20;
      --ais-pill-hover-bg: #28292a;
      --ais-card-bg: #28292c;
      --ais-card-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
      --ais-badge-user: #2d2f31;
      --ais-badge-user-text: #e8eaed;
      --ais-badge-model: #3c4043;
      --ais-badge-model-text: #e8eaed;
      --ais-badge-thought: #28292a;
      --ais-badge-thought-text: #9aa0a6;
      --ais-badge-title: #3c4043;
      --ais-badge-title-text: #e8eaed;
      --ais-success: #81c995;
    }

    #ais-launcher-btn {
      position: fixed;
      bottom: 24px;
      right: 24px;
      z-index: 999999;
      display: flex;
      align-items: center;
      gap: 8px;
      background: var(--ais-primary);
      color: var(--ais-bg);
      padding: 10px 16px;
      border-radius: 28px;
      border: 1px solid var(--ais-border);
      box-shadow: 0 4px 12px rgba(0,0,0,0.25);
      cursor: pointer;
      font-family: 'Google Sans', Roboto, sans-serif;
      font-size: 14px;
      font-weight: 500;
      transition: transform 0.2s, background-color 0.2s, box-shadow 0.2s;
    }
    #ais-launcher-btn:hover {
      background: var(--ais-primary-hover);
      transform: translateY(-2px);
      box-shadow: 0 6px 16px rgba(0,0,0,0.35);
    }
    #ais-launcher-btn svg {
      width: 18px;
      height: 18px;
      fill: currentColor;
    }

    #ais-modal-backdrop {
      position: fixed;
      top: 0;
      left: 0;
      width: 100vw;
      height: 100vh;
      background: rgba(0,0,0,0.55);
      backdrop-filter: blur(2px);
      z-index: 1000000;
      display: flex;
      align-items: center;
      justify-content: center;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.25s ease;
    }
    #ais-modal-backdrop.open {
      opacity: 1;
      pointer-events: auto;
    }

    #ais-modal {
      width: 960px;
      max-width: 95vw;
      height: 86vh;
      background: var(--ais-bg);
      color: var(--ais-text);
      border-radius: 12px;
      border: 1px solid var(--ais-border);
      box-shadow: 0 12px 36px rgba(0,0,0,0.35);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      font-family: 'Google Sans', Roboto, sans-serif;
    }

    .ais-modal-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 20px;
      border-bottom: 1px solid var(--ais-border);
      background: var(--ais-surface);
    }
    .ais-tabs {
      display: flex;
      gap: 8px;
    }
    .ais-tab {
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--ais-text-secondary);
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      transition: all 0.2s;
    }
    .ais-tab:hover {
      background: rgba(128,128,128,0.08);
      color: var(--ais-text);
    }
    .ais-tab.active {
      background: #e8eaed;
      border-color: #dadce0;
      color: #1f1f1f;
      font-weight: 600;
    }
    body.dark-theme .ais-tab.active,
    .ais-theme-dark .ais-tab.active {
      background: #3c4043;
      border-color: #5f6368;
      color: #e8eaed;
      font-weight: 600;
    }

    .ais-settings-sync-footer {
      display: flex !important;
      flex-direction: row !important;
      align-items: center !important;
      justify-content: space-between !important;
      border-top: 1px solid var(--ais-border);
      padding-top: 14px;
      margin-top: 4px;
      gap: 16px;
    }
    .ais-sync-status-group {
      display: flex !important;
      flex-direction: column !important;
      align-items: flex-start !important;
      gap: 5px;
    }
    .ais-sync-badge {
      display: inline-flex !important;
      align-items: center !important;
      gap: 7px;
      padding: 4px 11px;
      border-radius: 9999px;
      font-size: 12px;
      font-weight: 500;
      width: fit-content;
      line-height: 1;
      transition: all 0.2s ease;
    }
    .ais-sync-badge.saved {
      background: rgba(30, 142, 62, 0.08);
      border: 1px solid rgba(30, 142, 62, 0.25);
      color: #137333;
    }
    .ais-sync-badge.syncing {
      background: rgba(26, 115, 232, 0.08);
      border: 1px solid rgba(26, 115, 232, 0.25);
      color: #1a73e8;
    }
    .ais-sync-badge.idle {
      background: rgba(128, 128, 128, 0.08);
      border: 1px solid var(--ais-border);
      color: var(--ais-text-secondary);
    }
    .ais-sync-badge.error {
      background: rgba(217, 48, 37, 0.08);
      border: 1px solid rgba(217, 48, 37, 0.25);
      color: #d93025;
    }
    .ais-sync-badge-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      display: inline-block;
      flex-shrink: 0;
    }
    .ais-sync-badge.saved .ais-sync-badge-dot { background: #1e8e3e; }
    .ais-sync-badge.syncing .ais-sync-badge-dot {
      background: #1a73e8;
      animation: ais-pulse-dot 1.2s infinite ease-in-out;
    }
    .ais-sync-badge.idle .ais-sync-badge-dot { background: #80868b; }
    .ais-sync-badge.error .ais-sync-badge-dot { background: #d93025; }

    @keyframes ais-pulse-dot {
      0% { transform: scale(0.9); opacity: 0.6; }
      50% { transform: scale(1.25); opacity: 1; }
      100% { transform: scale(0.9); opacity: 0.6; }
    }

    body.dark-theme .ais-sync-badge.saved,
    .ais-theme-dark .ais-sync-badge.saved {
      background: rgba(52, 168, 83, 0.15);
      border-color: rgba(52, 168, 83, 0.3);
      color: #81c995;
    }
    body.dark-theme .ais-sync-badge.saved .ais-sync-badge-dot,
    .ais-theme-dark .ais-sync-badge.saved .ais-sync-badge-dot { background: #34a853; }

    body.dark-theme .ais-sync-badge.syncing,
    .ais-theme-dark .ais-sync-badge.syncing {
      background: rgba(138, 180, 248, 0.15);
      border-color: rgba(138, 180, 248, 0.3);
      color: #8ab4f8;
    }
    body.dark-theme .ais-sync-badge.syncing .ais-sync-badge-dot,
    .ais-theme-dark .ais-sync-badge.syncing .ais-sync-badge-dot { background: #8ab4f8; }

    body.dark-theme .ais-sync-badge.error,
    .ais-theme-dark .ais-sync-badge.error {
      background: rgba(242, 139, 130, 0.15);
      border-color: rgba(242, 139, 130, 0.3);
      color: #f28b82;
    }
    body.dark-theme .ais-sync-badge.error .ais-sync-badge-dot,
    .ais-theme-dark .ais-sync-badge.error .ais-sync-badge-dot { background: #f28b82; }

    .ais-sync-time-label {
      font-size: 11px;
      color: var(--ais-text-secondary);
      padding-left: 4px;
    }

    .ais-close-btn {
      background: transparent;
      border: none;
      color: var(--ais-text-secondary);
      font-size: 20px;
      cursor: pointer;
      padding: 6px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .ais-close-btn:hover {
      background: rgba(128,128,128,0.15);
      color: var(--ais-text);
    }

    .ais-modal-body {
      flex: 1;
      display: flex;
      overflow: hidden;
    }

    /* SEARCH VIEW */
    .ais-search-view {
      flex: 1;
      display: flex;
      flex-direction: column;
      padding: 20px;
      overflow: hidden;
    }
    .ais-search-box {
      display: flex;
      align-items: center;
      background: var(--ais-surface);
      border: 1px solid var(--ais-border);
      border-radius: 8px;
      padding: 10px 14px;
      gap: 10px;
    }
    .ais-search-box input {
      flex: 1;
      background: transparent;
      border: none;
      color: var(--ais-text);
      font-size: 16px;
      outline: none;
    }

    .ais-filters-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 16px;
      margin: 14px 0 10px 0;
      padding: 10px 14px;
      background: var(--ais-surface);
      border-radius: 8px;
      border: 1px solid var(--ais-border);
    }
    .ais-filter-title {
      font-size: 13px;
      font-weight: bold;
      color: var(--ais-text-secondary);
      margin-right: 4px;
    }
    .ais-checkbox-label {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      color: var(--ais-text);
      cursor: pointer;
      user-select: none;
    }
    .ais-checkbox-label input {
      cursor: pointer;
      accent-color: var(--ais-primary);
      width: 16px;
      height: 16px;
    }

    .ais-index-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 12px;
      font-size: 12px;
      color: var(--ais-text-secondary);
    }
    .ais-index-actions {
      display: flex;
      gap: 8px;
    }
    .ais-btn-action {
      background: transparent;
      border: 1px solid var(--ais-border);
      color: var(--ais-primary);
      padding: 5px 12px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
      font-weight: 500;
      display: flex;
      align-items: center;
      gap: 4px;
      transition: background 0.15s;
    }
    .ais-btn-action:hover {
      background: rgba(26,115,232,0.08);
    }

    .ais-results-list {
      flex: 1;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding-right: 6px;
    }
    .ais-result-card {
      background: var(--ais-surface);
      border: 1px solid var(--ais-border);
      border-radius: 8px;
      padding: 14px 16px;
      cursor: pointer;
      transition: border-color 0.2s, box-shadow 0.2s;
    }
    .ais-result-card:hover {
      border-color: var(--ais-primary);
      box-shadow: 0 2px 8px rgba(0,0,0,0.1);
    }
    .ais-result-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 8px;
    }
    .ais-result-title {
      font-size: 15px;
      font-weight: 600;
      color: var(--ais-primary);
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .ais-result-time {
      font-size: 12px;
      color: var(--ais-text-secondary);
    }
    .ais-snippets {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ais-snippet-item {
      font-size: 13px;
      line-height: 1.5;
      color: var(--ais-text);
      display: flex;
      align-items: flex-start;
      gap: 8px;
    }
    .ais-badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 500;
      padding: 2px 8px;
      border-radius: 12px;
      white-space: nowrap;
      flex-shrink: 0;
      margin-top: 1px;
    }
    .ais-badge-user { background: var(--ais-badge-user); color: var(--ais-badge-user-text); }
    .ais-badge-model { background: var(--ais-badge-model); color: var(--ais-badge-model-text); }
    .ais-badge-thought { background: var(--ais-badge-thought); color: var(--ais-badge-thought-text); }
    .ais-badge-title { background: var(--ais-badge-title); color: var(--ais-badge-title-text); }

    .ais-highlight {
      background: #fff3a8;
      color: #202124;
      font-weight: bold;
      border-radius: 2px;
      padding: 0 2px;
    }

    /* FOLDERS VIEW */
    .ais-folders-view {
      flex: 1;
      display: flex;
      overflow: hidden;
    }
    .ais-folder-sidebar {
      width: 280px;
      border-right: 1px solid var(--ais-border);
      background: var(--ais-surface);
      display: flex;
      flex-direction: column;
      padding: 14px;
      gap: 10px;
    }
    .ais-folder-actions {
      display: flex;
      gap: 8px;
    }
    .ais-folder-actions button {
      flex: 1;
      padding: 8px 10px;
      background: var(--ais-primary);
      color: #fff;
      border: none;
      border-radius: 6px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .ais-folder-list {
      flex: 1;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .ais-folder-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 10px;
      border-radius: 6px;
      cursor: pointer;
      color: var(--ais-text);
      font-size: 13px;
      transition: background 0.15s;
    }
    .ais-folder-item:hover {
      background: rgba(128,128,128,0.1);
    }
    .ais-folder-item.active {
      background: rgba(26,115,232,0.15);
      color: var(--ais-primary);
      font-weight: 500;
    }
    .ais-folder-toggle {
      background: transparent;
      border: none;
      color: var(--ais-text-secondary);
      cursor: pointer;
      font-size: 9px;
      width: 16px;
      height: 16px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-right: 2px;
      padding: 0;
      transition: color 0.15s;
    }
    .ais-folder-toggle:hover {
      color: var(--ais-primary);
    }
    .ais-folder-item-actions {
      display: none;
      align-items: center;
      gap: 2px;
    }
    .ais-folder-item:hover .ais-folder-item-actions {
      display: flex;
    }
    .ais-folder-action-btn {
      background: transparent;
      border: none;
      color: var(--ais-text-secondary);
      cursor: pointer;
      font-size: 11px;
      padding: 2px 4px;
      border-radius: 4px;
      transition: background 0.15s, color 0.15s;
    }
    .ais-folder-action-btn:hover {
      background: rgba(128,128,128,0.2);
      color: var(--ais-primary);
    }
    .ais-folder-action-btn.delete:hover {
      color: #d93025;
    }
    .ais-folder-count {
      font-size: 11px;
      color: var(--ais-text-secondary);
      background: rgba(128,128,128,0.12);
      padding: 1px 6px;
      border-radius: 10px;
    }

    .ais-breadcrumbs {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 500;
      color: var(--ais-text-secondary);
      margin-bottom: 8px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--ais-border);
      flex-wrap: wrap;
    }
    .ais-breadcrumb-item {
      cursor: pointer;
      color: var(--ais-text-secondary);
      transition: color 0.15s;
    }
    .ais-breadcrumb-item:hover {
      color: var(--ais-text-primary);
      text-decoration: underline;
    }
    .ais-breadcrumb-item.active,
    .ais-breadcrumb-item.current {
      color: var(--ais-primary);
      font-weight: 600;
      cursor: default;
      text-decoration: none;
    }
    .ais-subfolder-chips {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .ais-subfolder-chip {
      background: var(--ais-surface);
      border: 1px solid var(--ais-border);
      color: var(--ais-text);
      padding: 4px 10px;
      border-radius: 16px;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.15s;
    }
    .ais-subfolder-chip:hover {
      border-color: var(--ais-primary);
      color: var(--ais-primary);
      background: rgba(26,115,232,0.06);
    }
    .ais-subfolder-add-chip {
      background: transparent;
      border: 1px dashed var(--ais-border);
      color: var(--ais-primary);
      padding: 4px 10px;
      border-radius: 16px;
      font-size: 12px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .ais-subfolder-add-chip:hover {
      border-color: var(--ais-primary);
      background: rgba(26,115,232,0.08);
    }
    .ais-header-parent-select {
      background: var(--ais-bg);
      border: 1px solid var(--ais-border);
      border-radius: 12px;
      color: var(--ais-text);
      font-size: 12px;
      padding: 2px 6px;
      outline: none;
      max-width: 140px;
    }

    .ais-folder-content {
      flex: 1;
      padding: 20px;
      display: flex;
      flex-direction: column;
      overflow-y: auto;
      gap: 10px;
    }
    .ais-folder-prompt-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 14px;
      background: var(--ais-surface);
      border: 1px solid var(--ais-border);
      border-radius: 6px;
    }
    .ais-folder-prompt-name {
      font-size: 14px;
      color: var(--ais-text);
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .ais-folder-prompt-name:hover {
      color: var(--ais-primary);
      text-decoration: underline;
    }
    .ais-folder-select {
      background: var(--ais-bg);
      color: var(--ais-text);
      border: 1px solid var(--ais-border);
      padding: 4px 8px;
      border-radius: 4px;
      font-size: 13px;
      cursor: pointer;
      outline: none;
    }

    /* SETTINGS & CLOUD SYNC VIEW */
    .ais-settings-view {
      flex: 1;
      padding: 24px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .ais-settings-card {
      background: var(--ais-surface);
      border: 1px solid var(--ais-border);
      border-radius: 8px;
      padding: 18px 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .ais-settings-card-title {
      font-size: 16px;
      font-weight: 600;
      color: var(--ais-primary);
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .ais-settings-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 6px 0;
    }
    .ais-settings-row-info {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .ais-settings-label {
      font-size: 14px;
      font-weight: 500;
      color: var(--ais-text);
    }
    .ais-settings-desc {
      font-size: 12px;
      color: var(--ais-text-secondary);
    }
    .ais-btn-group {
      display: flex;
      gap: 10px;
      margin-top: 6px;
    }

    /* ACTIVE CHAT HEADER FOLDER BAR */
    #ais-active-chat-folder-bar {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-left: 14px;
      padding: 3px 10px;
      background: rgba(128, 128, 128, 0.12);
      border: 1px solid var(--ais-border);
      border-radius: 20px;
      font-size: 13px;
      font-weight: 500;
      color: var(--ais-text);
      vertical-align: middle;
      user-select: none;
      transition: border-color 0.2s, background 0.2s;
    }
    #ais-active-chat-folder-bar:hover {
      border-color: var(--ais-primary);
    }
    .ais-header-folder-subgroup {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    #ais-header-folder-select {
      background: transparent;
      color: var(--ais-text);
      border: none;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      outline: none;
      padding: 2px 2px;
      max-width: 170px;
    }
    #ais-header-folder-select option {
      background: var(--ais-bg);
      color: var(--ais-text);
    }
    .ais-header-btn-icon {
      background: transparent;
      border: none;
      color: var(--ais-text-secondary);
      cursor: pointer;
      font-size: 13px;
      border-radius: 50%;
      width: 22px;
      height: 22px;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s, color 0.15s, transform 0.15s;
    }
    .ais-header-btn-icon:hover {
      background: rgba(128, 128, 128, 0.2);
      color: var(--ais-primary);
      transform: scale(1.15);
    }
    .ais-header-folder-input {
      background: var(--ais-bg);
      border: 1px solid var(--ais-primary);
      border-radius: 12px;
      color: var(--ais-text);
      font-size: 12px;
      padding: 2px 8px;
      outline: none;
      width: 130px;
    }
    .ais-header-btn-sm {
      background: transparent;
      border: none;
      cursor: pointer;
      font-size: 12px;
      font-weight: bold;
      width: 20px;
      height: 20px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s;
    }
    .ais-header-btn-sm.confirm {
      color: var(--ais-success);
    }
    .ais-header-btn-sm.confirm:hover {
      background: rgba(30, 142, 62, 0.2);
    }
    .ais-header-btn-sm.cancel {
      color: #d93025;
    }
    .ais-header-btn-sm.cancel:hover {
      background: rgba(217, 48, 37, 0.2);
    }
    .ais-header-folder-status {
      font-size: 11px;
      color: var(--ais-success);
      font-weight: bold;
      padding-left: 4px;
      animation: aisFadeIn 0.2s ease-in;
    }
    @keyframes aisFadeIn {
      from { opacity: 0; transform: translateY(-2px); }
      to { opacity: 1; transform: translateY(0); }
    }

    /* Hide Sync Prompt from native Google AI Studio sidebar */
    ms-nav-item:has([title*="AI Studio Enhancer Sync"]),
    a:has([title*="AI Studio Enhancer Sync"]),
    .prompt-list-item:has([title*="AI Studio Enhancer Sync"]) {
      display: none !important;
    }


    /* --------------------------------------------------------------------- */
    /* SIDEBAR FOLDER TREE (UNDER "History" in EXPLORE)                       */
    /* --------------------------------------------------------------------- */
    .ais-sidebar-folder-tree {
      margin: 4px 0 12px 0;
      padding: 4px 6px;
      box-sizing: border-box;
      user-select: none;
      font-family: inherit;
    }
    .ais-sb-header {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-bottom: 6px;
      padding: 0 4px;
      position: relative;
    }
    .ais-sb-filter-wrapper {
      position: relative;
      flex: 1;
      display: flex;
      align-items: center;
    }
    .ais-sb-filter-input {
      width: 100%;
      height: 24px;
      background: var(--ais-pill-bg);
      border: 1px solid var(--ais-border);
      border-radius: 12px;
      padding: 0 20px 0 8px;
      font-size: 11px;
      color: var(--ais-text-primary);
      outline: none;
      box-sizing: border-box;
      transition: border-color 0.15s, background 0.15s;
    }
    .ais-sb-filter-input:focus {
      border-color: var(--ais-text-primary);
    }
    .ais-sb-filter-input::placeholder {
      color: var(--ais-text-disabled);
    }
    .ais-sb-clear-btn {
      position: absolute;
      right: 5px;
      top: 50%;
      transform: translateY(-50%);
      width: 14px;
      height: 14px;
      border-radius: 50%;
      border: none;
      background: transparent;
      color: var(--ais-text-disabled);
      font-size: 10px;
      line-height: 1;
      display: none;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
    }
    .ais-sb-clear-btn:hover {
      color: var(--ais-text-primary);
      background: var(--ais-bg-hover);
    }
    .ais-sb-icon-btn {
      width: 24px;
      height: 24px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--ais-pill-bg);
      border: 1px solid var(--ais-border);
      border-radius: 50%;
      color: var(--ais-text-secondary);
      cursor: pointer;
      font-size: 11px;
      padding: 0;
      line-height: 1;
      transition: all 0.15s;
      flex-shrink: 0;
    }
    .ais-sb-icon-btn:hover {
      background: var(--ais-bg-hover);
      color: var(--ais-text-primary);
      border-color: var(--ais-text-secondary);
    }
    .ais-sb-list-wrap {
      display: flex;
      flex-direction: column;
      gap: 1px;
      max-height: calc(100vh - 260px);
      min-height: 80px;
      overflow-y: auto;
      overflow-x: hidden;
      padding-right: 2px;
      transition: max-height 0.2s ease;
    }
    .ais-sb-list-wrap::-webkit-scrollbar {
      width: 3px;
    }
    .ais-sb-list-wrap::-webkit-scrollbar-thumb {
      background: var(--ais-border);
      border-radius: 2px;
    }
    .ais-sb-node {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 28px;
      padding: 0 8px;
      border-radius: 14px;
      font-size: 12px;
      color: var(--ais-text-secondary);
      cursor: pointer;
      box-sizing: border-box;
      transition: background 0.12s, color 0.12s;
      position: relative;
      user-select: none;
    }
    .ais-sb-node:hover {
      background: var(--ais-bg-hover);
      color: var(--ais-text-primary);
    }
    .ais-sb-node.active {
      background: var(--ais-bg-active);
      color: var(--ais-text-primary);
      font-weight: 500;
    }
    .ais-sb-chevron {
      width: 12px;
      height: 12px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 9px;
      color: var(--ais-text-disabled);
      cursor: pointer;
      transition: transform 0.15s ease;
      flex-shrink: 0;
    }
    .ais-sb-chevron.expanded {
      transform: rotate(90deg);
    }
    .ais-sb-chevron-spacer {
      width: 12px;
      height: 12px;
      flex-shrink: 0;
    }
    .ais-sb-icon {
      font-size: 12px;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      opacity: 0.85;
    }
    .ais-sb-name {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ais-sb-count {
      font-size: 10px;
      color: var(--ais-text-disabled);
      margin-left: 4px;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }
    .ais-sb-node.active .ais-sb-count {
      color: var(--ais-text-primary);
      font-weight: 600;
    }

    /* --------------------------------------------------------------------- */
    /* CONTEXT MENU (RIGHT CLICK / ПКМ НА ПАПКЕ)                             */
    /* --------------------------------------------------------------------- */
    .ais-folder-context-menu {
      position: fixed;
      z-index: 9999999;
      background: var(--ais-card-bg);
      border: 1px solid var(--ais-border);
      border-radius: 8px;
      box-shadow: var(--ais-card-shadow);
      padding: 4px 0;
      min-width: 175px;
      font-family: inherit;
      animation: aisPopIn 0.12s ease-out;
      user-select: none;
    }
    .ais-context-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      font-size: 12px;
      color: var(--ais-text-primary);
      cursor: pointer;
      transition: background 0.12s;
    }
    .ais-context-item:hover {
      background: var(--ais-bg-hover);
      color: var(--ais-text-primary);
    }
    .ais-context-item.danger:hover {
      background: rgba(234, 67, 53, 0.12);
      color: #ea4335;
    }
    .ais-context-icon {
      font-size: 13px;
      width: 16px;
      text-align: center;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      opacity: 0.8;
    }
    .ais-context-divider {
      height: 1px;
      background: var(--ais-border-subtle);
      margin: 3px 0;
    }

    @keyframes aisPopIn {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: translateY(0); }
    }
    /* --------------------------------------------------------------------- */
    /* NATIVE SETTINGS MENU INTEGRATION (.mat-mdc-menu-panel)                */
    /* --------------------------------------------------------------------- */
    .ais-native-menu-header {
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.6px;
      color: var(--ais-text-disabled);
      padding: 8px 16px 4px 16px;
      user-select: none;
    }
    .ais-native-menu-item {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      padding: 0 16px;
      min-height: 38px;
      border: none;
      background: transparent;
      color: var(--ais-text-primary);
      font-family: inherit;
      font-size: 13px;
      cursor: pointer;
      text-align: left;
      box-sizing: border-box;
      text-decoration: none;
      transition: background 0.12s;
      user-select: none;
    }
    .ais-native-menu-item:hover {
      background: var(--ais-bg-hover);
      color: var(--ais-text-primary);
    }
    .ais-native-menu-icon {
      font-size: 15px;
      width: 18px;
      text-align: center;
      line-height: 1;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      opacity: 0.8;
    }
    .ais-native-menu-toggle {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      padding: 7px 16px;
      box-sizing: border-box;
      font-size: 12px;
      color: var(--ais-text-primary);
      cursor: pointer;
      user-select: none;
      transition: background 0.12s;
    }
    .ais-native-menu-toggle:hover {
      background: var(--ais-bg-hover);
    }
    .ais-native-menu-toggle input {
      cursor: pointer;
      margin-left: 8px;
    }
    .ais-native-menu-divider {
      height: 1px;
      background: var(--ais-border-subtle);
      margin: 4px 0;
    }

    /* --------------------------------------------------------------------- */
    /* LIBRARY TOP BAR & SCOPE STRIP (CLEAN & FULL WIDTH)                     */
    /* --------------------------------------------------------------------- */
    .ais-lib-top-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      min-height: 24px;
      padding: 6px 0 8px 0;
      margin-bottom: 8px;
      border-bottom: 1px solid var(--ais-border-subtle);
      box-sizing: border-box;
      user-select: none;
    }
    .ais-breadcrumbs-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 13px;
      color: var(--ais-text-secondary);
    }
    .ais-breadcrumb-sep {
      color: var(--ais-text-disabled);
      font-size: 11px;
    }

    /* --------------------------------------------------------------------- */
    /* SEARCH WRAPPER & MINIMALIST DOT INDICATOR SCOPE FILTERS (VARIANT 3)   */
    /* --------------------------------------------------------------------- */
    .ais-search-wrapper {
      position: relative;
      display: inline-flex;
      flex-direction: column;
      align-items: flex-end;
      flex-shrink: 0;
      box-sizing: border-box;
    }
    .ais-scope-dots-row {
      position: absolute;
      top: calc(100% + 3px);
      right: 0;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      user-select: none;
      font-family: inherit;
      white-space: nowrap;
      z-index: 5;
    }
    .ais-scope-dots-label {
      font-size: 8.5px;
      color: var(--ais-text-disabled, #80868b);
      font-weight: 400;
      white-space: nowrap;
      margin-right: -2px;
    }
    .ais-scope-dot-btn {
      background: transparent;
      border: none;
      padding: 1px 2px;
      font-size: 9px;
      font-family: inherit;
      font-weight: 400;
      color: var(--ais-text-disabled, #80868b);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 3.5px;
      line-height: 12px;
      transition: all 0.15s ease;
      white-space: nowrap;
      outline: none;
      border-radius: 4px;
    }
    .ais-scope-dot-btn:hover {
      color: var(--ais-text-primary, #1b1b1e);
      background: var(--ais-bg-hover, rgba(0, 0, 0, 0.04));
    }
    .ais-scope-indicator-dot {
      width: 4px;
      height: 4px;
      border-radius: 50%;
      background-color: var(--ais-border, #dadce0);
      transition: background-color 0.15s ease, transform 0.15s ease;
      flex-shrink: 0;
      display: inline-block;
    }
    .ais-scope-dot-btn.active {
      color: var(--ais-text-primary, #1f1f1f);
      font-weight: 500;
    }
    .ais-scope-dot-btn.active .ais-scope-indicator-dot {
      background-color: var(--ais-text-primary, #1f1f1f);
      transform: scale(1.15);
    }

    /* Dark theme overrides for Variant 3 */
    body.dark-theme .ais-scope-dots-label,
    .ais-theme-dark .ais-scope-dots-label {
      color: #70757a;
    }
    body.dark-theme .ais-scope-dot-btn,
    .ais-theme-dark .ais-scope-dot-btn {
      color: #70757a;
    }
    body.dark-theme .ais-scope-dot-btn:hover,
    .ais-theme-dark .ais-scope-dot-btn:hover {
      color: #e8eaed;
      background: rgba(255, 255, 255, 0.06);
    }
    body.dark-theme .ais-scope-indicator-dot,
    .ais-theme-dark .ais-scope-indicator-dot {
      background-color: #5f6368;
    }
    body.dark-theme .ais-scope-dot-btn.active,
    .ais-theme-dark .ais-scope-dot-btn.active {
      color: #e8eaed;
      font-weight: 500;
    }
    body.dark-theme .ais-scope-dot-btn.active .ais-scope-indicator-dot,
    .ais-theme-dark .ais-scope-dot-btn.active .ais-scope-indicator-dot {
      background-color: #e8eaed;
      transform: scale(1.15);
    }

    /* Cloud Drive Status Dot (Mounted directly beside native Google Drive icon) */
    .ais-cloud-drive-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #34a853;
      display: inline-block;
      flex-shrink: 0;
      margin-left: 2px;
      margin-right: 6px;
      box-shadow: 0 0 3px rgba(52, 168, 83, 0.6);
      cursor: pointer;
      vertical-align: middle;
      align-self: center;
      transition: background 0.2s, transform 0.2s;
    }
    .ais-cloud-drive-dot.idle {
      background: #80868b;
      box-shadow: none;
    }
    .ais-cloud-drive-dot.syncing {
      background: #fbbc04;
      box-shadow: 0 0 5px rgba(251, 188, 4, 0.8);
      animation: aisDrivePulse 1s infinite alternate;
    }
    .ais-cloud-drive-dot.error {
      background: #ea4335;
      box-shadow: 0 0 5px rgba(234, 67, 53, 0.8);
    }
    @keyframes aisDrivePulse {
      from { opacity: 0.4; transform: scale(0.85); }
      to { opacity: 1; transform: scale(1.15); }
    }

    /* Table row enhancements */
    td.cdk-column-name {
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
      min-height: 48px;
      box-sizing: border-box;
      gap: 16px;
    }
    .ais-row-meta-right {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-left: auto;
      flex-shrink: 0;
      white-space: nowrap;
    }
    .ais-row-folder-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: var(--ais-pill-bg, rgba(0, 0, 0, 0.04));
      color: var(--ais-text-secondary, #5f6368);
      border: 1px solid var(--ais-border, rgba(215, 216, 218, 0.5));
      border-radius: 6px;
      padding: 1px 7px;
      font-size: 11px;
      font-weight: 400;
      cursor: pointer;
      transition: all 0.15s;
      vertical-align: middle;
      user-select: none;
      flex-shrink: 0;
      white-space: nowrap;
      line-height: 1.3;
    }
    .ais-row-folder-badge:hover {
      background: var(--ais-pill-hover-bg);
      border-color: var(--ais-border-active);
      color: var(--ais-text-primary);
    }
    .ais-row-folder-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      opacity: 0.7;
    }
    .ais-row-folder-name {
      line-height: 1.2;
    }
    .ais-row-match-chip {
      font-size: 12px;
      color: var(--ais-text-secondary);
      background: var(--ais-bg-hover);
      padding: 3px 8px;
      border-radius: 0 4px 4px 0;
      margin-top: 4px;
      line-height: 1.4;
      border-left: 2px solid var(--ais-text-secondary);
      max-width: 750px;
    }
    .ais-row-match-chip mark {
      background: rgba(255, 235, 59, 0.35);
      color: inherit;
      border-radius: 2px;
      padding: 0 2px;
      font-weight: 600;
    }
    .ais-row-match-tag {
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      color: var(--ais-text-primary);
      margin-right: 6px;
      letter-spacing: 0.3px;
    }
    .ais-lib-search-badge {
      font-size: 12px;
      color: var(--ais-text-primary);
      background: var(--ais-pill-bg);
      border: 1px solid var(--ais-border);
      padding: 2px 8px;
      border-radius: 12px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-left: auto;
      white-space: nowrap;
      flex-shrink: 0;
      vertical-align: middle;
    }
    .ais-catalog-step {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding-top: 10px;
      border-top: 1px solid var(--ais-border-subtle, var(--ais-border));
    }
    .ais-catalog-textarea {
      width: 100%;
      min-height: 110px;
      resize: vertical;
      box-sizing: border-box;
      background: var(--ais-bg);
      color: var(--ais-text);
      border: 1px solid var(--ais-border);
      border-radius: 6px;
      padding: 8px 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      line-height: 1.4;
      outline: none;
    }
    .ais-catalog-textarea:focus {
      border-color: var(--ais-text-primary, #1f1f1f);
    }
    .ais-catalog-preview {
      background: var(--ais-bg);
      border: 1px solid var(--ais-border);
      border-radius: 6px;
      padding: 10px 12px;
      font-size: 12px;
      color: var(--ais-text);
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 240px;
      overflow-y: auto;
    }
    .ais-catalog-preview-list {
      margin: 0;
      padding-left: 16px;
      display: flex;
      flex-direction: column;
      gap: 3px;
      color: var(--ais-text-secondary);
    }
    .ais-catalog-status {
      font-size: 12px;
      color: var(--ais-text-secondary);
    }
    .ais-catalog-status.error {
      color: #d93025;
    }
    .ais-catalog-status.ok {
      color: var(--ais-success, #1e8e3e);
    }
  `;

  class AISUIManager {
    constructor() {
      this.modalBackdrop = null;
      this.currentTab = 'search'; // 'search' | 'folders' | 'settings'
      this.selectedFolderId = 'all';
      this.expandedFolderIds = new Set();
      this.currentHeaderPromptId = null;
      this.isCreatingHeaderFolder = false;
      this.debounceTimer = null;

      // Sidebar & Navigation Integration
      this.showBuildManage = GM_getValue('ais_show_build_manage', false);
      this.showExploreModalities = GM_getValue('ais_show_explore_modalities', false);
      this.showFolderTags = GM_getValue('ais_show_folder_tags', true);
      this.sidebarFolderFilterQuery = '';
      this._lastFilterKey = null;

      // Library Integration State (https://aistudio.google.com/library)
      this.libSelectedFolderId = 'all';
      this.libSearchQuery = '';
      this.libSearchTimeout = null;
      this.libSearchResults = null;
      this.isFilteringLibraryTable = false;
      this.searchScopes = {
        searchTitle: GM_getValue('ais_search_searchTitle', true),
        searchUser: GM_getValue('ais_search_searchUser', true),
        searchModel: GM_getValue('ais_search_searchModel', true),
        searchThought: GM_getValue('ais_search_searchThought', true),
      };
    }

    setSearchScope(key, value) {
      if (!(key in this.searchScopes)) return;
      this.searchScopes[key] = !!value;
      GM_setValue(`ais_search_${key}`, this.searchScopes[key]);
      this._syncSearchScopeControls();
    }

    _syncSearchScopeControls() {
      const chkMap = {
        searchUser: '#ais-chk-user',
        searchModel: '#ais-chk-model',
        searchThought: '#ais-chk-thought',
        searchTitle: '#ais-chk-title',
      };
      for (const [key, sel] of Object.entries(chkMap)) {
        const chk = document.querySelector(sel);
        if (chk) chk.checked = !!this.searchScopes[key];
      }
      document.querySelectorAll('.ais-scope-dot-btn[data-scope]').forEach((btn) => {
        const key = btn.getAttribute('data-scope');
        if (key && key in this.searchScopes) {
          btn.classList.toggle('active', !!this.searchScopes[key]);
        }
      });
    }

    switchTab(tabName) {
      this.currentTab = tabName;
      const tabs = this.modalBackdrop?.querySelectorAll('.ais-tab');
      tabs?.forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
      this.renderTabContent();
    }

    _formatIndexStats(allPrompts, totalHint = 0) {
      const totalCount = Math.max(allPrompts.length, totalHint);
      const indexedPrompts = allPrompts.filter((p) => p.indexedAt > 0);
      const withMessages = indexedPrompts.filter((p) => p.messages && p.messages.length > 0).length;
      const nonChatCount = indexedPrompts.length - withMessages;
      const label = `Проиндексировано: ${indexedPrompts.length} из ${totalCount} диалогов ${nonChatCount > 0 ? `(${withMessages} с перепиской)` : ''}`;
      const title = nonChatCount > 0 ? `(${withMessages} с сообщениями, ${nonChatCount} пустых/системных)` : '';
      return { totalCount, indexedCount: indexedPrompts.length, withMessages, nonChatCount, label, title };
    }

    async _promptCreateFolder(parentId = null, parentName = '', color = DEFAULT_FOLDER_COLOR) {
      const message = parentId
        ? `Создать подпапку внутри "${parentName || ''}":`
        : 'Введите название новой корневой папки:';
      const name = prompt(message);
      if (!name || !name.trim()) return null;
      return await AISFolderManager.createFolder(name.trim(), color || DEFAULT_FOLDER_COLOR, parentId || null);
    }

    async _promptRenameFolder(folder) {
      if (!folder) return null;
      const newName = prompt(`Переименовать папку "${folder.name}":`, folder.name);
      if (!newName || !newName.trim() || newName.trim() === folder.name) return null;
      const trimmed = newName.trim();
      await AISFolderManager.renameFolder(folder.id, trimmed);
      return trimmed;
    }

    async _confirmDeleteFolder(folder) {
      const confirmed = confirm(
        `Удалить папку "${folder?.name || ''}" и все её подпапки?\n\n(Все диалоги сохранятся и будут перемещены в категорию "Без папки")`
      );
      if (!confirmed) return false;
      await AISFolderManager.deleteFolder(folder.id);
      return true;
    }

    static buildFolderSelectOptions(folders, selectedFolderId = null, includeNew = false, emptyLabel = '(Без папки)') {
      const flattened = AISFolderManager.getFlattenedTree(folders);
      let options = `<option value="">${AISFolderManager.escapeHtml(emptyLabel)}</option>`;
      for (const item of flattened) {
        const indent = item.depth > 0 ? '&nbsp;&nbsp;'.repeat(item.depth) + '└&nbsp;' : '';
        const sel = selectedFolderId === item.id ? 'selected' : '';
        options += `<option value="${AISFolderManager.escapeHtml(item.id)}" ${sel}>${indent}📁 ${AISFolderManager.escapeHtml(item.name)}</option>`;
      }
      if (includeNew) {
        options += `<option value="__NEW_FOLDER__">➕ Новая папка...</option>`;
      }
      return options;
    }

    init() {
      try { this.injectStyles(); } catch (e) { console.warn('[AIS Enhancer] injectStyles warning:', e); }
      try { this.detectAiStudioTheme(); } catch (e) { console.warn('[AIS Enhancer] detectTheme warning:', e); }
      try { this.createLauncher(); } catch (e) { console.warn('[AIS Enhancer] createLauncher warning:', e); }
      try { this.createModal(); } catch (e) { console.warn('[AIS Enhancer] createModal warning:', e); }
      try { this.registerShortcuts(); } catch (e) { console.warn('[AIS Enhancer] registerShortcuts warning:', e); }
      try { this.observeChatNavigation(); } catch (e) { console.warn('[AIS Enhancer] observeChat warning:', e); }
      try { this.observeNavigation(); } catch (e) { console.warn('[AIS Enhancer] observeNav warning:', e); }
      try { this.checkCloudSyncOnLoad(); } catch (e) { console.warn('[AIS Enhancer] checkCloudSync warning:', e); }
    }

    injectStyles() {
      if (document.getElementById('ais-enhanced-styles')) return;
      const target = document.head || document.documentElement || document.body;
      if (!target) return;
      const style = document.createElement('style');
      style.id = 'ais-enhanced-styles';
      style.textContent = UI_STYLES;
      target.appendChild(style);
    }

    detectAiStudioTheme() {
      const checkAndApply = () => {
        const doc = document.documentElement;
        const body = document.body;
        let isDark = false;

        if (doc.classList.contains('dark-theme') || body?.classList.contains('dark-theme') ||
            doc.classList.contains('theme-dark') || body?.classList.contains('theme-dark') ||
            doc.classList.contains('dark') || body?.classList.contains('dark')) {
          isDark = true;
        } else if (doc.getAttribute('data-theme') === 'dark' || body?.getAttribute('data-theme') === 'dark' ||
                   doc.getAttribute('color-scheme') === 'dark' || body?.getAttribute('color-scheme') === 'dark') {
          isDark = true;
        } else {
          const candidates = [
            document.querySelector('ms-library'),
            document.querySelector('ms-library-page'),
            document.querySelector('.mat-drawer-content'),
            document.querySelector('.mat-drawer-container'),
            document.querySelector('ms-app'),
            document.querySelector('main'),
            body,
            doc
          ];
          for (const el of candidates) {
            if (!el) continue;
            const bg = window.getComputedStyle(el).backgroundColor;
            if (!bg || bg === 'transparent' || bg.includes('rgba(0, 0, 0, 0)')) continue;
            const rgb = bg.match(/\d+/g);
            if (rgb && rgb.length >= 3) {
              const brightness = (Number(rgb[0]) * 299 + Number(rgb[1]) * 587 + Number(rgb[2]) * 114) / 1000;
              isDark = brightness < 128;
              break;
            }
          }
        }

        if (body) {
          body.classList.toggle('ais-theme-dark', isDark);
          body.classList.toggle('ais-theme-light', !isDark);
        }
        if (this.modalBackdrop) {
          this.modalBackdrop.classList.toggle('ais-theme-dark', isDark);
          this.modalBackdrop.classList.toggle('ais-theme-light', !isDark);
        }
      };

      checkAndApply();
      if (!this._themeObserver) {
        this._themeObserver = new MutationObserver(() => checkAndApply());
        this._themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style', 'color-scheme'] });
        if (document.body) {
          this._themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme', 'style', 'color-scheme'] });
        }
      }
    }

    createLauncher() {
      if (document.getElementById('ais-launcher-btn')) return;
      const btn = document.createElement('button');
      btn.id = 'ais-launcher-btn';
      btn.innerHTML = `
        <svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 11.99 14 9.5 14z"/></svg>
        <span>Поиск и Папки</span>
      `;
      btn.title = 'Открыть поиск и папки (Ctrl + Shift + F)';
      btn.addEventListener('click', () => this.openModal());
      document.body.appendChild(btn);

      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('🔍 Полнотекстовый поиск', () => {
          this.currentTab = 'search';
          this.openModal();
        });
        GM_registerMenuCommand('📁 Папки диалогов', () => {
          this.currentTab = 'folders';
          this.openModal();
        });
        GM_registerMenuCommand('⚙️ Настройки и Синхронизация', () => {
          this.currentTab = 'settings';
          this.openModal();
        });
      }
    }

    createModal() {
      if (document.getElementById('ais-modal-backdrop')) return;

      const backdrop = document.createElement('div');
      backdrop.id = 'ais-modal-backdrop';
      backdrop.innerHTML = `
        <div id="ais-modal">
          <div class="ais-modal-header">
            <div class="ais-tabs">
              <button class="ais-tab ${this.currentTab === 'search' ? 'active' : ''}" data-tab="search">
                🔍 Полнотекстовый поиск
              </button>
              <button class="ais-tab ${this.currentTab === 'folders' ? 'active' : ''}" data-tab="folders">
                📁 Папки и диалоги
              </button>
              <button class="ais-tab ${this.currentTab === 'settings' ? 'active' : ''}" data-tab="settings">
                ⚙️ Настройки и Синхронизация
              </button>
            </div>
            <button class="ais-close-btn" title="Закрыть (Esc)">✕</button>
          </div>
          <div class="ais-modal-body" id="ais-modal-content"></div>
        </div>
      `;

      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) this.closeModal();
      });

      backdrop.querySelector('.ais-close-btn').addEventListener('click', () => this.closeModal());

      const tabs = backdrop.querySelectorAll('.ais-tab');
      tabs.forEach((tab) => {
        tab.addEventListener('click', () => this.switchTab(tab.dataset.tab));
      });

      document.body.appendChild(backdrop);
      this.modalBackdrop = backdrop;
      this.detectAiStudioTheme();
    }

    async syncPromptsFromDom() {
      try {
        const links = document.querySelectorAll('a.name-link, a[href*="/prompts/"]');
        let added = 0;
        for (const link of links) {
          const href = link.getAttribute('href') || link.href || '';
          const pId = extractPromptId(href);
          if (!pId) continue;

          const title = (link.getAttribute('title') || link.textContent || '').trim() || 'Без названия';
          if (isSyncPromptTitle(title)) continue;

          apiClient.knownPrompts.set(pId, { id: pId, title, updatedAt: Date.now() });
          const existing = await db.getPrompt(pId);
          if (!existing) {
            await db.savePrompt({
              id: pId,
              title,
              folderId: null,
              updatedAt: Date.now(),
              messages: [],
              indexedAt: 0,
            });
            added++;
          }
        }

        if (apiClient.knownPrompts.size === 0) {
          const allStored = await db.getAllPrompts();
          for (const p of allStored) {
            if (p.title !== SYNC_PROMPT_TITLE) {
              apiClient.knownPrompts.set(p.id, { id: p.id, title: p.title, updatedAt: p.updatedAt });
            }
          }
        }
        return added;
      } catch (e) {
        console.warn('[AIS Enhancer] DOM prompt discovery error:', e);
        return 0;
      }
    }

    async openModal() {
      this.detectAiStudioTheme();
      await this.syncPromptsFromDom();
      this.modalBackdrop.classList.add('open');
      this.switchTab(this.currentTab);
    }

    closeModal() {
      this.modalBackdrop.classList.remove('open');
    }

    registerShortcuts() {
      window.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.shiftKey && (e.key === 'F' || e.key === 'А')) {
          e.preventDefault();
          this.currentTab = 'search';
          this.openModal();
        } else if (e.ctrlKey && e.shiftKey && (e.key === 'P' || e.key === 'З')) {
          e.preventDefault();
          this.currentTab = 'folders';
          this.openModal();
        } else if (e.key === 'Escape' && this.modalBackdrop?.classList.contains('open')) {
          this.closeModal();
        }
      });
    }

    updateCloudStatus(text, state = 'saved') {
      const cleanText = text.replace(/^☁️\s*/, '');
      const txt = document.getElementById('ais-settings-sync-status-text');
      const badge = document.getElementById('ais-settings-sync-badge');
      if (txt) txt.innerText = cleanText;
      const normalizedState = (state === 'error' ? 'error' : state === 'syncing' ? 'syncing' : state === 'idle' ? 'idle' : 'saved');
      if (badge) {
        badge.className = 'ais-sync-badge ' + normalizedState;
      }

      if (state === 'saved') {
        const timeEl = document.getElementById('ais-settings-last-sync-time');
        const lastSync = GM_getValue('ais_last_sync_timestamp', null);
        if (timeEl) {
          timeEl.innerText = lastSync ? `Последняя синхронизация: ${new Date(lastSync).toLocaleString()}` : 'Последняя синхронизация: Еще не выполнялась';
        }
      }

      const driveDot = document.getElementById('ais-cloud-drive-dot');
      if (driveDot) {
        driveDot.className = 'ais-cloud-drive-dot ' + normalizedState;
        driveDot.title = `Google Drive: ${cleanText} (кликните для настроек)`;
      }
    }

    renderTabContent() {
      const container = document.getElementById('ais-modal-content');
      if (!container) return;

      if (this.currentTab === 'search') {
        this.renderSearchView(container);
      } else if (this.currentTab === 'folders') {
        this.renderFoldersView(container);
      } else {
        this.renderSettingsView(container);
      }
    }

    // -----------------------------------------------------------------------
    // UI: SEARCH TAB
    // -----------------------------------------------------------------------
    async renderSearchView(container) {
      const allPrompts = await db.getUserPrompts();
      const stats = this._formatIndexStats(allPrompts, apiClient.knownPrompts.size);

      container.innerHTML = `
        <div class="ais-search-view">
          <div class="ais-search-box">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
            <input type="text" id="ais-search-input" placeholder="Поиск по сообщениям, ответам и размышлениям..." autofocus />
          </div>

          <div class="ais-filters-row">
            <span class="ais-filter-title">Искать по:</span>
            <label class="ais-checkbox-label">
              <input type="checkbox" id="ais-chk-user" ${this.searchScopes.searchUser ? 'checked' : ''} />
              <span>👤 Сообщения пользователя</span>
            </label>
            <label class="ais-checkbox-label">
              <input type="checkbox" id="ais-chk-model" ${this.searchScopes.searchModel ? 'checked' : ''} />
              <span>🤖 Ответы ИИ</span>
            </label>
            <label class="ais-checkbox-label">
              <input type="checkbox" id="ais-chk-thought" ${this.searchScopes.searchThought ? 'checked' : ''} />
              <span>🧠 "Размышления" (Thinking)</span>
            </label>
            <label class="ais-checkbox-label">
              <input type="checkbox" id="ais-chk-title" ${this.searchScopes.searchTitle ? 'checked' : ''} />
              <span>🏷️ Заголовки</span>
            </label>
          </div>

          <div class="ais-index-bar">
            <span id="ais-index-status" title="${stats.title}">
              ${stats.label}
            </span>
            <div class="ais-index-actions">
              <button class="ais-btn-action" id="ais-index-all-btn">
                🔄 Индексировать все
              </button>
            </div>
          </div>

          <div class="ais-results-list" id="ais-results-container">
            <div style="text-align: center; color: var(--ais-text-secondary); margin-top: 60px;">
              Введите поисковый запрос выше для мгновенного поиска по диалогам
            </div>
          </div>
        </div>
      `;

      const input = container.querySelector('#ais-search-input');
      const chkUser = container.querySelector('#ais-chk-user');
      const chkModel = container.querySelector('#ais-chk-model');
      const chkThought = container.querySelector('#ais-chk-thought');
      const chkTitle = container.querySelector('#ais-chk-title');
      const indexBtn = container.querySelector('#ais-index-all-btn');

      const triggerSearch = () => {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.executeSearch(input.value);
        }, 200);
      };

      input.addEventListener('input', triggerSearch);

      const updateFilter = (key, val) => {
        this.setSearchScope(key, val);
        triggerSearch();
      };

      chkUser.addEventListener('change', (e) => updateFilter('searchUser', e.target.checked));
      chkModel.addEventListener('change', (e) => updateFilter('searchModel', e.target.checked));
      chkThought.addEventListener('change', (e) => updateFilter('searchThought', e.target.checked));
      chkTitle.addEventListener('change', (e) => updateFilter('searchTitle', e.target.checked));

      indexBtn.addEventListener('click', () => this.handleStartIndexing(indexBtn));
    }

    async executeSearch(query) {
      const container = document.getElementById('ais-results-container');
      if (!container) return;

      if (!query.trim()) {
        container.innerHTML = `
          <div style="text-align: center; color: var(--ais-text-secondary); margin-top: 60px;">
            Введите поисковый запрос выше для мгновенного поиска по диалогам
          </div>
        `;
        return;
      }

      container.innerHTML = `<div style="text-align: center; color: var(--ais-text-secondary); margin-top: 30px;">Поиск...</div>`;

      const results = await AISSearchEngine.search(query, this.searchScopes);

      if (results.length === 0) {
        container.innerHTML = `
          <div style="text-align: center; color: var(--ais-text-secondary); margin-top: 40px;">
            Ничего не найдено по запросу "<b>${AISFolderManager.escapeHtml(query)}</b>" с выбранными фильтрами.
          </div>
        `;
        return;
      }

      const allFolders = await db.getAllFolders();
      container.innerHTML = '';
      for (const res of results) {
        const card = document.createElement('div');
        card.className = 'ais-result-card';

        const dateStr = res.updatedAt ? new Date(res.updatedAt).toLocaleDateString() : '';

        let folderBadge = '';
        if (res.folderId) {
          const path = AISFolderManager.getFolderPath(res.folderId, allFolders);
          if (path.length > 0) {
            folderBadge = `<span style="font-size: 11px; background: rgba(26,115,232,0.12); color: var(--ais-primary); padding: 1px 6px; border-radius: 10px;">📁 ${AISFolderManager.escapeHtml(path.map((f) => f.name).join(' / '))}</span>`;
          }
        }

        let snippetsHtml = '';
        for (const m of res.matches) {
          let badgeClass = 'ais-badge-model';
          if (m.type === 'user') badgeClass = 'ais-badge-user';
          if (m.type === 'thought') badgeClass = 'ais-badge-thought';
          if (m.type === 'title') badgeClass = 'ais-badge-title';

          snippetsHtml += `
            <div class="ais-snippet-item">
              <span class="ais-badge ${badgeClass}">${m.label}</span>
              <span>${m.snippet}</span>
            </div>
          `;
        }

        card.innerHTML = `
          <div class="ais-result-header">
            <div class="ais-result-title">
              <span>💬 ${AISFolderManager.escapeHtml(res.title)}</span>
              ${folderBadge}
              <span style="font-size: 11px; background: rgba(128,128,128,0.15); padding: 1px 6px; border-radius: 10px; color: var(--ais-text-secondary)">
                ${res.matchCount} совп.
              </span>
            </div>
            <div class="ais-result-time">${dateStr}</div>
          </div>
          <div class="ais-snippets">${snippetsHtml}</div>
        `;

        card.addEventListener('click', () => {
          this.closeModal();
          this.navigateToPrompt(res.id);
        });

        container.appendChild(card);
      }
    }

    async handleStartIndexing(buttonEl) {
      if (apiClient.isIndexing) {
        apiClient.stopIndexing();
        buttonEl.innerText = 'Остановка...';
        return;
      }

      const statusEl = document.getElementById('ais-index-status');
      buttonEl.innerText = '⏹️ Остановить индексацию';

      await apiClient.indexAllPrompts((progress) => {
        if (statusEl) {
          statusEl.innerText = `Индексация: ${progress.current} из ${progress.total} (${progress.currentTitle})`;
        }
      });

      buttonEl.innerText = '🔄 Индексировать все';
      const allPrompts = await db.getUserPrompts();
      const stats = this._formatIndexStats(allPrompts);

      if (statusEl) {
        statusEl.innerText = stats.label;
        statusEl.title = stats.title;
      }
    }

    // -----------------------------------------------------------------------
    // UI: FOLDERS TAB
    // -----------------------------------------------------------------------
    async renderFoldersView(container) {
      const folders = await db.getAllFolders();
      const prompts = AISFolderManager.getMergedPrompts(await db.getUserPrompts());

      container.innerHTML = `
        <div class="ais-folders-view">
          <div class="ais-folder-sidebar">
            <div class="ais-folder-actions">
              <button id="ais-create-folder-btn">➕ Новая папка (в корень)</button>
            </div>

            <div class="ais-folder-list" id="ais-folders-tree">
              <!-- Folder items rendered dynamically -->
            </div>
          </div>

          <div class="ais-folder-content" id="ais-folder-prompts">
            <!-- Prompts belonging to selected folder -->
          </div>
        </div>
      `;

      this.renderFolderList(folders, prompts);
      this.renderFolderPrompts(prompts, folders);

      container.querySelector('#ais-create-folder-btn').addEventListener('click', async () => {
        const newF = await this._promptCreateFolder(null);
        if (newF) {
          this.selectedFolderId = newF.id;
          this.renderTabContent();
        }
      });
    }

    renderFolderList(folders, prompts) {
      const tree = document.getElementById('ais-folders-tree');
      if (!tree) return;

      const totalCount = prompts.length;
      const uncategorizedCount = AISFolderManager.getUnsortedPrompts(folders, prompts).length;

      let html = `
        <div class="ais-folder-item ${this.selectedFolderId === 'all' ? 'active' : ''}" data-fid="all">
          <div style="display:flex; align-items:center; gap:6px;">
            <span style="width:16px;"></span>
            <span>📁 Все диалоги</span>
          </div>
          <span class="ais-folder-count">${totalCount}</span>
        </div>
        <div class="ais-folder-item ${this.selectedFolderId === 'unassigned' ? 'active' : ''}" data-fid="unassigned">
          <div style="display:flex; align-items:center; gap:6px;">
            <span style="width:16px;"></span>
            <span>📂 Без папки</span>
          </div>
          <span class="ais-folder-count">${uncategorizedCount}</span>
        </div>
        <hr style="border: none; border-top: 1px solid var(--ais-border); margin: 6px 0;" />
      `;

      const treeRoots = AISFolderManager.buildFolderTree(folders, prompts);

      const renderTreeNode = (node, depth = 0) => {
        const hasChildren = node.children && node.children.length > 0;
        const isExpanded = this.expandedFolderIds.has(node.id);
        const directCount = node.directCount;
        const paddingLeft = depth * 14 + 6;

        let nodeHtml = `
          <div class="ais-folder-item ${this.selectedFolderId === node.id ? 'active' : ''}" data-fid="${node.id}" style="padding-left: ${paddingLeft}px;">
            <div style="display:flex; align-items:center; gap:4px; overflow:hidden;">
              ${
                hasChildren
                  ? `<button class="ais-folder-toggle" data-toggleid="${node.id}" title="${isExpanded ? 'Свернуть' : 'Развернуть'}">${isExpanded ? '▼' : '▶'}</button>`
                  : `<span style="width:16px; display:inline-block;"></span>`
              }
              <span style="color:${AISFolderManager.escapeHtml(node.color || DEFAULT_FOLDER_COLOR)}; flex-shrink:0;">📁</span>
              <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${AISFolderManager.escapeHtml(node.name)}">${AISFolderManager.escapeHtml(node.name)}</span>
            </div>
            <div style="display:flex; align-items:center; gap:4px; flex-shrink:0;">
              <span class="ais-folder-count">${directCount}</span>
              <div class="ais-folder-item-actions">
                <button class="ais-folder-action-btn ais-add-sub-btn" data-parentid="${node.id}" title="Создать подпапку">➕</button>
                <button class="ais-folder-action-btn ais-rename-btn" data-renameid="${node.id}" title="Переименовать">✏️</button>
                <button class="ais-folder-action-btn delete ais-folder-del-btn" data-delid="${node.id}" title="Удалить">✕</button>
              </div>
            </div>
          </div>
        `;

        if (hasChildren && isExpanded) {
          for (const child of node.children) {
            nodeHtml += renderTreeNode(child, depth + 1);
          }
        }
        return nodeHtml;
      };

      for (const root of treeRoots) {
        html += renderTreeNode(root, 0);
      }

      tree.innerHTML = html;

      // Event handlers
      tree.querySelectorAll('.ais-folder-toggle').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const fid = btn.dataset.toggleid;
          if (this.expandedFolderIds.has(fid)) {
            this.expandedFolderIds.delete(fid);
          } else {
            this.expandedFolderIds.add(fid);
          }
          this.renderFolderList(folders, prompts);
        });
      });

      tree.querySelectorAll('.ais-folder-item').forEach((item) => {
        item.addEventListener('click', (e) => {
          if (e.target.closest('.ais-folder-toggle') || e.target.closest('.ais-folder-action-btn')) return;
          this.selectedFolderId = item.dataset.fid;
          this.renderFolderList(folders, prompts);
          this.renderFolderPrompts(prompts, folders);
        });
      });

      tree.querySelectorAll('.ais-add-sub-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const pId = btn.dataset.parentid;
          const parentFolder = folders.find((f) => f.id === pId);
          const newF = await this._promptCreateFolder(pId, parentFolder?.name);
          if (newF) {
            this.expandedFolderIds.add(pId);
            this.selectedFolderId = newF.id;
            this.renderTabContent();
          }
        });
      });

      tree.querySelectorAll('.ais-rename-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const target = folders.find((f) => f.id === btn.dataset.renameid);
          if (await this._promptRenameFolder(target)) {
            this.renderTabContent();
          }
        });
      });

      tree.querySelectorAll('.ais-folder-del-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const target = folders.find((f) => f.id === btn.dataset.delid);
          if (target && (await this._confirmDeleteFolder(target))) {
            if (this.selectedFolderId === target.id) this.selectedFolderId = 'all';
            this.renderTabContent();
          }
        });
      });
    }

    renderFolderPrompts(prompts, folders) {
      const content = document.getElementById('ais-folder-prompts');
      if (!content) return;

      // 1. Breadcrumbs
      let breadcrumbsHtml = '<div class="ais-breadcrumbs">';
      if (this.selectedFolderId === 'all') {
        breadcrumbsHtml += `<span class="ais-breadcrumb-item active">📁 Все диалоги</span>`;
      } else if (this.selectedFolderId === 'unassigned') {
        breadcrumbsHtml += `<span class="ais-breadcrumb-item active">📂 Без папки</span>`;
      } else {
        breadcrumbsHtml += `<span class="ais-breadcrumb-item" data-fid="all">📁 Все диалоги</span> <span>/</span> `;
        const path = AISFolderManager.getFolderPath(this.selectedFolderId, folders);
        path.forEach((f, idx) => {
          const isLast = idx === path.length - 1;
          if (isLast) {
            breadcrumbsHtml += `<span class="ais-breadcrumb-item active">📁 ${AISFolderManager.escapeHtml(f.name)}</span>`;
          } else {
            breadcrumbsHtml += `<span class="ais-breadcrumb-item" data-fid="${f.id}">📁 ${AISFolderManager.escapeHtml(f.name)}</span> <span>/</span> `;
          }
        });
      }
      breadcrumbsHtml += '</div>';

      // 2. Direct subfolder chips if folder has children (or quick AI cataloging button in Unassigned)
      let chipsHtml = '';
      if (this.selectedFolderId === 'unassigned') {
        const unsortedCount = AISFolderManager.getUnsortedPrompts(folders, prompts).length;
        if (unsortedCount > 0) {
          chipsHtml += `
            <div class="ais-subfolder-chips">
              <button class="ais-subfolder-add-chip" id="ais-jump-to-catalog-btn" title="Подготовить промпт для нейросети и загрузить JSON-ответ">
                🤖 Каталогизировать через AI (${unsortedCount})
              </button>
            </div>
          `;
        }
      } else if (this.selectedFolderId !== 'all') {
        const directCounts = new Map();
        for (const p of prompts) {
          if (p.folderId) directCounts.set(p.folderId, (directCounts.get(p.folderId) || 0) + 1);
        }
        const subfolders = folders.filter((f) => f.parentId === this.selectedFolderId);
        chipsHtml += `<div class="ais-subfolder-chips">`;
        if (subfolders.length > 0) {
          for (const sf of subfolders) {
            const count = directCounts.get(sf.id) || 0;
            chipsHtml += `
              <button class="ais-subfolder-chip" data-fid="${sf.id}">
                📁 ${AISFolderManager.escapeHtml(sf.name)} <span class="ais-folder-count">${count}</span>
              </button>
            `;
          }
        }
        chipsHtml += `
          <button class="ais-subfolder-add-chip" data-parentid="${this.selectedFolderId}">➕ Создать подпапку</button>
        </div>`;
      }

      // 3. Filtered prompts
      let filtered = prompts;
      if (this.selectedFolderId === 'unassigned') {
        filtered = AISFolderManager.getUnsortedPrompts(folders, prompts);
      } else if (this.selectedFolderId !== 'all') {
        filtered = prompts.filter((p) => p.folderId === this.selectedFolderId);
      }

      let promptsHtml = '';
      if (filtered.length === 0) {
        promptsHtml = `
          <div style="text-align: center; color: var(--ais-text-secondary); margin-top: 40px;">
            В этой категории пока нет диалогов. Назначьте папку диалогу с помощью выпадающего списка ниже или из шапки чата.
          </div>
        `;
      } else {
        for (const p of filtered) {
          const folderOptions = AISUIManager.buildFolderSelectOptions(folders, p.folderId);
          promptsHtml += `
            <div class="ais-folder-prompt-row">
              <span class="ais-folder-prompt-name" data-pid="${p.id}">
                💬 ${AISFolderManager.escapeHtml(p.title || 'Без названия')}
              </span>
              <div style="display:flex; align-items:center; gap:8px;">
                <select class="ais-folder-select" data-pid="${p.id}">
                  ${folderOptions}
                </select>
              </div>
            </div>
          `;
        }
      }

      content.innerHTML = breadcrumbsHtml + chipsHtml + promptsHtml;

      // Event handlers for breadcrumbs and chips
      content.querySelectorAll('.ais-breadcrumb-item[data-fid], .ais-subfolder-chip[data-fid]').forEach((el) => {
        el.addEventListener('click', () => {
          this.selectedFolderId = el.dataset.fid;
          this.renderFolderList(folders, prompts);
          this.renderFolderPrompts(prompts, folders);
        });
      });

      content.querySelectorAll('.ais-subfolder-add-chip').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pId = btn.dataset.parentid;
          const parentFolder = folders.find((f) => f.id === pId);
          const newF = await this._promptCreateFolder(pId, parentFolder?.name);
          if (newF) {
            this.expandedFolderIds.add(pId);
            this.selectedFolderId = newF.id;
            this.renderTabContent();
          }
        });
      });

      content.querySelector('#ais-jump-to-catalog-btn')?.addEventListener('click', async () => {
        this.switchTab('settings');
        setTimeout(() => {
          document.getElementById('ais-catalog-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
      });

      content.querySelectorAll('.ais-folder-prompt-name').forEach((el) => {
        el.addEventListener('click', () => {
          this.closeModal();
          this.navigateToPrompt(el.dataset.pid);
        });
      });

      content.querySelectorAll('.ais-folder-select').forEach((sel) => {
        sel.addEventListener('change', async (e) => {
          const pid = sel.dataset.pid;
          const fid = e.target.value || null;
          await AISFolderManager.assignPromptToFolder(pid, fid);
          this.refreshFolderCounts();
          this.refreshDialogHeader();
        });
      });
    }

    // -----------------------------------------------------------------------
    // UI: SETTINGS & CLOUD SYNC TAB
    // -----------------------------------------------------------------------
    async renderSettingsView(container) {
      const allPrompts = await db.getUserPrompts();
      const folders = await db.getAllFolders();
      const lastSync = GM_getValue('ais_last_sync_timestamp', null);
      const lastSyncStr = lastSync ? `Последняя синхронизация: ${new Date(lastSync).toLocaleString()}` : 'Последняя синхронизация: Еще не выполнялась';
      const statusTitle = driveSync.lastSyncStatus === 'saved' ? 'Все изменения сохранены в облаке' :
                          driveSync.lastSyncStatus === 'syncing' ? 'Идет синхронизация...' :
                          driveSync.lastSyncStatus === 'error' ? 'Ошибка синхронизации' :
                          (lastSync ? 'Все изменения сохранены в облаке' : 'Синхронизация готова к первому запуску');
      const statusState = driveSync.lastSyncStatus === 'syncing' ? 'syncing' :
                          driveSync.lastSyncStatus === 'error' ? 'error' :
                          lastSync ? 'saved' : 'idle';
      const autoSyncCloud = GM_getValue('ais_autosync_cloud', true);
      const autoPullOnStart = GM_getValue('ais_autopull_start', true);

      container.innerHTML = `
        <div class="ais-settings-view">
          <!-- CARD 1: GOOGLE DRIVE CLOUD SYNC -->
          <div class="ais-settings-card">
            <div class="ais-settings-card-title">
              <span>☁️ Синхронизация через Google Диск (Режим Google Sheets)</span>
            </div>

            <div class="ais-settings-row">
              <div class="ais-settings-row-info">
                <span class="ais-settings-label">Автосохранение в реальном времени</span>
                <span class="ais-settings-desc">При каждом новом сообщении в диалоге или изменении папок индекс автоматически сохраняется на ваш Google Диск без лишних действий.</span>
              </div>
              <input type="checkbox" id="ais-set-autosync-cloud" ${autoSyncCloud ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--ais-primary);" />
            </div>

            <div class="ais-settings-row">
              <div class="ais-settings-row-info">
                <span class="ais-settings-label">Автозагрузка обновлений при открытии страницы</span>
                <span class="ais-settings-desc">При открытии AI Studio на новом ПК скрипт автоматически проверит Google Диск и загрузит свежую базу без необходимости повторной индексации.</span>
              </div>
              <input type="checkbox" id="ais-set-autopull-start" ${autoPullOnStart ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--ais-primary);" />
            </div>

            <div class="ais-settings-sync-footer">
              <div class="ais-sync-status-group">
                <div class="ais-sync-badge ${statusState}" id="ais-settings-sync-badge">
                  <span class="ais-sync-badge-dot"></span>
                  <span id="ais-settings-sync-status-text">${statusTitle}</span>
                </div>
                <div class="ais-sync-time-label" id="ais-settings-last-sync-time">${lastSyncStr}</div>
              </div>
              <div class="ais-btn-group">
                <button class="ais-btn-action" id="ais-btn-manual-push">☁️ Выгрузить на Диск (Push)</button>
                <button class="ais-btn-action" id="ais-btn-manual-pull">⬇️ Загрузить с Диска (Pull)</button>
              </div>
            </div>
          </div>

          <!-- CARD 2: LOCAL INDEX STATS -->
          <div class="ais-settings-card">
            <div class="ais-settings-card-title">
              <span>📊 Состояние локальной базы IndexedDB</span>
            </div>
            <div class="ais-settings-desc">
              Всего чатов в памяти: <b>${allPrompts.length}</b> &nbsp;|&nbsp; 
              Создано папок: <b>${folders.length}</b> &nbsp;|&nbsp; 
              Размер базы не ограничен лимитами localStorage.
            </div>
            <div class="ais-btn-group">
              <button class="ais-btn-action" id="ais-btn-reindex-all" style="color:var(--ais-primary);">
                🔄 Переиндексировать диалоги
              </button>
              <button class="ais-btn-action" id="ais-btn-clear-db" style="color:#d93025; border-color:#d93025;">
                🗑️ Очистить локальную базу
              </button>
            </div>
          </div>

          <!-- CARD 3: LOCAL BACKUP / RESTORE -->
          <div class="ais-settings-card">
            <div class="ais-settings-card-title">
              <span>💾 Локальное резервное копирование (Файл JSON)</span>
            </div>
            <div class="ais-settings-desc">
              Экспорт структуры папок и связей диалогов в локальный файл на диск для автономного резервного копирования.
            </div>
            <div class="ais-btn-group">
              <button class="ais-btn-action" id="ais-btn-file-export">💾 Экспорт файла</button>
              <button class="ais-btn-action" id="ais-btn-file-import">📂 Импорт файла</button>
              <input type="file" id="ais-settings-file-input" accept=".json" style="display:none;" />
            </div>
          </div>

          <!-- CARD 3.5: AI CATALOGING (PROMPT EXPORT -> JSON IMPORT) -->
          <div class="ais-settings-card" id="ais-catalog-card">
            <div class="ais-settings-card-title">
              <span>🤖 AI-каталогизация неотсортированных диалогов</span>
            </div>
            <div class="ais-settings-desc">
              Скрипт формирует промпт с текущей структурой папок (${folders.length}) и списком неотсортированных диалогов (${AISFolderManager.getUnsortedPrompts(folders, AISFolderManager.getMergedPrompts(allPrompts)).length}). Отправьте его любой нейросети, затем загрузите JSON-ответ файлом (.json / .txt) или вставьте текстом ниже.
            </div>

            <div class="ais-catalog-step">
              <div class="ais-settings-desc"><b>Шаг 1.</b> Подготовка промпта</div>
              <label class="ais-checkbox-label">
                <input type="checkbox" id="ais-cat-include-snippets" checked />
                <span>Добавлять фрагмент первого сообщения пользователя (до 180 символов, повышает точность)</span>
              </label>
              <label class="ais-checkbox-label">
                <input type="checkbox" id="ais-cat-allow-new" checked />
                <span>Разрешить нейросети предлагать новые папки (<code>newFolders</code>)</span>
              </label>
              <div class="ais-btn-group" style="flex-wrap:wrap; align-items:center;">
                <button class="ais-btn-action" id="ais-cat-copy-prompt">📋 Скопировать промпт</button>
                <button class="ais-btn-action" id="ais-cat-download-prompt">💾 Скачать промпт (.txt)</button>
                <span class="ais-catalog-status" id="ais-cat-prompt-status"></span>
              </div>
            </div>

            <div class="ais-catalog-step">
              <div class="ais-settings-desc"><b>Шаг 2.</b> Ответ нейросети (JSON или .json / .txt файл)</div>
              <label class="ais-checkbox-label">
                <input type="checkbox" id="ais-cat-only-unsorted" checked />
                <span>Не перезаписывать уже распределённые по папкам диалоги</span>
              </label>
              <div class="ais-btn-group" style="flex-wrap:wrap; align-items:center;">
                <button class="ais-btn-action" id="ais-cat-upload-btn">📂 Загрузить файл (.json / .txt)</button>
                <input type="file" id="ais-cat-file-input" accept=".json,.txt,text/plain,application/json" style="display:none;" />
                <button class="ais-btn-action" id="ais-cat-parse-btn">🔍 Проверить и показать план</button>
                <button class="ais-btn-action" id="ais-cat-clear-btn">✕ Очистить</button>
              </div>
              <textarea id="ais-cat-response-text" class="ais-catalog-textarea" placeholder="Вставьте сюда ответ нейросети (чистый JSON или Markdown-блок с JSON)..."></textarea>
              <div class="ais-catalog-status" id="ais-cat-parse-status"></div>
            </div>

            <div class="ais-catalog-step" id="ais-cat-preview-wrap" style="display:none;">
              <div class="ais-settings-desc"><b>Шаг 3.</b> Предпросмотр изменений перед применением</div>
              <div class="ais-catalog-preview" id="ais-cat-preview-box"></div>
              <div class="ais-btn-group">
                <button class="ais-btn-action" id="ais-cat-apply-btn" style="font-weight:600;">✅ Применить каталогизацию</button>
              </div>
            </div>
          </div>

          <!-- CARD 4: SIDEBAR NAVIGATION & SERVICES -->
          <div class="ais-settings-card">
            <div class="ais-settings-card-title">
              <span>🧭 Боковая панель навигации (Sidebar)</span>
            </div>
            <div class="ais-settings-row">
              <div class="ais-settings-row-info">
                <span class="ais-settings-label">Отображать служебные разделы BUILD и MANAGE</span>
                <span class="ais-settings-desc">По умолчанию разделы BUILD и MANAGE скрыты из бокового меню для компактности и перенесены в выпадающее меню шестерёнки ⚙️ внизу сайдбара.</span>
              </div>
              <input type="checkbox" id="ais-set-show-build-manage" ${this.showBuildManage ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--ais-primary);" />
            </div>
            <div class="ais-settings-row">
              <div class="ais-settings-row-info">
                <span class="ais-settings-label">Отображать разделы Images, Video, Audio, Decisions в EXPLORE</span>
                <span class="ais-settings-desc">По умолчанию скрыты, чтобы освободить место по вертикали для дерева папок под пунктом History (Playground и History всегда видны).</span>
              </div>
              <input type="checkbox" id="ais-set-show-explore-modalities" ${this.showExploreModalities ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--ais-primary);" />
            </div>
            <div class="ais-settings-row">
              <div class="ais-settings-row-info">
                <span class="ais-settings-label">Отображать теги папок в списке диалогов</span>
                <span class="ais-settings-desc">Показывает компактный бейдж папки в правой части строки в общем списке «Все диалоги» (внутри конкретной папки тег скрывается).</span>
              </div>
              <input type="checkbox" id="ais-set-show-folder-tags" ${this.showFolderTags ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--ais-primary);" />
            </div>
          </div>
        </div>
      `;

      // Event handlers
      container.querySelector('#ais-set-autosync-cloud').addEventListener('change', (e) => {
        GM_setValue('ais_autosync_cloud', e.target.checked);
      });

      container.querySelector('#ais-set-autopull-start').addEventListener('change', (e) => {
        GM_setValue('ais_autopull_start', e.target.checked);
      });

      container.querySelector('#ais-set-show-build-manage')?.addEventListener('change', (e) => {
        this.applySidebarToggle('showBuildManage', e.target.checked);
      });

      container.querySelector('#ais-set-show-explore-modalities')?.addEventListener('change', (e) => {
        this.applySidebarToggle('showExploreModalities', e.target.checked);
      });

      container.querySelector('#ais-set-show-folder-tags')?.addEventListener('change', (e) => {
        this.applySidebarToggle('showFolderTags', e.target.checked);
      });

      container.querySelector('#ais-btn-manual-push').addEventListener('click', () => this.handleDrivePush());
      container.querySelector('#ais-btn-manual-pull').addEventListener('click', () => this.handleDrivePull());

      container.querySelector('#ais-btn-reindex-all').addEventListener('click', async () => {
        this.switchTab('search');
        const indexBtn = document.getElementById('ais-index-all-btn');
        if (indexBtn) this.handleStartIndexing(indexBtn);
      });

      container.querySelector('#ais-btn-clear-db').addEventListener('click', async () => {
        if (confirm('Очистить локальную базу данных IndexedDB? Все папки и поисковый индекс будут удалены (их можно будет восстановить из облака Google Диска).')) {
          await db.clearAllData();
          alert('Локальная база очищена.');
          this.renderTabContent();
        }
      });

      container.querySelector('#ais-btn-file-export').addEventListener('click', () => {
        AISFolderManager.exportStructure();
      });

      const fileInput = container.querySelector('#ais-settings-file-input');
      container.querySelector('#ais-btn-file-import').addEventListener('click', () => {
        fileInput.click();
      });

      fileInput.addEventListener('change', async (e) => {
        if (e.target.files && e.target.files[0]) {
          try {
            await AISFolderManager.importStructure(e.target.files[0]);
            alert('Структура успешно импортирована из файла!');
            this.renderTabContent();
          } catch (err) {
            alert('Ошибка импорта: ' + err.message);
          }
        }
      });

      // AI Cataloging handlers
      let pendingCatalogPlan = null;
      const catPromptStatus = container.querySelector('#ais-cat-prompt-status');
      const catParseStatus = container.querySelector('#ais-cat-parse-status');
      const catTextarea = container.querySelector('#ais-cat-response-text');
      const catFileInput = container.querySelector('#ais-cat-file-input');
      const catPreviewWrap = container.querySelector('#ais-cat-preview-wrap');
      const catPreviewBox = container.querySelector('#ais-cat-preview-box');
      const catApplyBtn = container.querySelector('#ais-cat-apply-btn');

      const setStatus = (el, text, cls = '') => {
        if (!el) return;
        el.textContent = text;
        el.className = 'ais-catalog-status' + (cls ? ' ' + cls : '');
      };

      const getPromptOpts = () => ({
        includeSnippets: !!container.querySelector('#ais-cat-include-snippets')?.checked,
        allowNewFolders: !!container.querySelector('#ais-cat-allow-new')?.checked,
      });

      const exportCatalogPrompt = async (mode) => {
        try {
          const built = await AISFolderManager.buildCatalogPrompt(getPromptOpts());
          if (built.unsortedCount === 0) {
            setStatus(catPromptStatus, 'Нет неотсортированных диалогов.', 'ok');
            return;
          }
          const kb = (built.charCount / 1024).toFixed(1);
          const fname = `aistudio_catalog_prompt_${new Date().toISOString().slice(0, 10)}.txt`;
          if (mode === 'copy') {
            const copied = await AISFolderManager.copyTextToClipboard(built.promptText);
            if (copied) {
              setStatus(catPromptStatus, `Скопировано: ${built.unsortedCount} диалогов, ${built.folderCount} папок (~${kb} KB)`, 'ok');
            } else {
              AISFolderManager.downloadTextFile(fname, built.promptText);
              setStatus(catPromptStatus, `Буфер недоступен — промпт скачан файлом (~${kb} KB)`, 'ok');
            }
          } else {
            AISFolderManager.downloadTextFile(fname, built.promptText);
            setStatus(catPromptStatus, `Скачан ${fname}: ${built.unsortedCount} диалогов (~${kb} KB)`, 'ok');
          }
        } catch (err) {
          setStatus(catPromptStatus, 'Ошибка: ' + err.message, 'error');
        }
      };

      container.querySelector('#ais-cat-copy-prompt')?.addEventListener('click', () => exportCatalogPrompt('copy'));
      container.querySelector('#ais-cat-download-prompt')?.addEventListener('click', () => exportCatalogPrompt('download'));

      const runPreview = async () => {
        pendingCatalogPlan = null;
        if (catPreviewWrap) catPreviewWrap.style.display = 'none';
        try {
          const curFolders = await db.getAllFolders();
          const curPrompts = AISFolderManager.getMergedPrompts(await db.getAllPrompts());
          const onlyUnsorted = !!container.querySelector('#ais-cat-only-unsorted')?.checked;
          const plan = AISFolderManager.parseCatalogResponse(catTextarea?.value || '', curFolders, curPrompts, { onlyUnsorted });
          pendingCatalogPlan = plan;

          const esc = AISFolderManager.escapeHtml;
          const summaryParts = [
            `Новых папок: <b>${plan.newFoldersToCreate.length}</b>`,
            `Переиспользовано: <b>${plan.reusedFolders.length}</b>`,
            `К назначению: <b>${plan.validAssignments.length}</b>`,
            `Пропущено: <b>${plan.totalSkipped}</b>`,
          ];

          let html = `<div>${summaryParts.join(' &nbsp;|&nbsp; ')}</div>`;

          if (plan.totalSkipped > 0) {
            const reasons = [];
            if (plan.skipped.nullFolder) reasons.push(`null: ${plan.skipped.nullFolder}`);
            if (plan.skipped.alreadyAssigned) reasons.push(`уже в папке: ${plan.skipped.alreadyAssigned}`);
            if (plan.skipped.unknownPrompt) reasons.push(`неизв. диалог: ${plan.skipped.unknownPrompt}`);
            if (plan.skipped.unknownFolder) reasons.push(`неизв. папка: ${plan.skipped.unknownFolder}`);
            if (plan.skipped.duplicate) reasons.push(`дубликаты: ${plan.skipped.duplicate}`);
            html += `<div class="ais-catalog-status">Причины пропуска: ${esc(reasons.join(', '))}</div>`;
          }

          if (plan.warnings.length > 0) {
            html += `<div class="ais-catalog-status error">${plan.warnings.slice(0, 5).map((w) => '⚠ ' + esc(w)).join('<br/>')}</div>`;
          }

          if (plan.newFoldersToCreate.length > 0) {
            html += `<div><b>Новые папки:</b></div><ul class="ais-catalog-preview-list">${plan.newFoldersToCreate.map((f) => `<li>${esc(f.path)}</li>`).join('')}</ul>`;
          }

          if (plan.validAssignments.length > 0) {
            const sample = plan.validAssignments.slice(0, 15);
            html += `<div><b>Примеры распределения (${sample.length} из ${plan.validAssignments.length}):</b></div><ul class="ais-catalog-preview-list">${sample.map((a) => `<li>${esc(a.promptTitle)} → <b>${esc(a.targetPath)}</b></li>`).join('')}</ul>`;
          }

          if (catPreviewBox) catPreviewBox.innerHTML = html;
          if (catPreviewWrap) catPreviewWrap.style.display = 'flex';
          if (catApplyBtn) {
            catApplyBtn.disabled = plan.newFoldersToCreate.length === 0 && plan.validAssignments.length === 0;
          }
          setStatus(catParseStatus, 'План проверен и готов к применению.', 'ok');
        } catch (err) {
          setStatus(catParseStatus, 'Ошибка разбора: ' + err.message, 'error');
        }
      };

      container.querySelector('#ais-cat-parse-btn')?.addEventListener('click', runPreview);

      container.querySelector('#ais-cat-upload-btn')?.addEventListener('click', () => {
        catFileInput?.click();
      });

      catFileInput?.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (ev) => {
          if (catTextarea) catTextarea.value = String(ev.target?.result || '');
          setStatus(catParseStatus, `Загружен файл: ${file.name}`, 'ok');
          await runPreview();
        };
        reader.onerror = () => setStatus(catParseStatus, 'Не удалось прочитать файл.', 'error');
        reader.readAsText(file, 'utf-8');
        e.target.value = '';
      });

      container.querySelector('#ais-cat-clear-btn')?.addEventListener('click', () => {
        pendingCatalogPlan = null;
        if (catTextarea) catTextarea.value = '';
        if (catPreviewWrap) catPreviewWrap.style.display = 'none';
        setStatus(catParseStatus, '');
      });

      catApplyBtn?.addEventListener('click', async () => {
        if (!pendingCatalogPlan) return;
        try {
          catApplyBtn.disabled = true;
          const res = await AISFolderManager.applyCatalogPlan(pendingCatalogPlan);
          pendingCatalogPlan = null;
          await this.renderSidebarTreeContent();
          await this.renderBreadcrumbs();
          const table = document.querySelector(SEL_TABLE);
          if (table) await this.applyLibraryFilter(table, true);
          alert(`✅ Каталогизация применена!\n\nСоздано папок: ${res.createdFolders}\nРаспределено диалогов: ${res.assignedPrompts}`);
          this.renderTabContent();
        } catch (err) {
          catApplyBtn.disabled = false;
          setStatus(catParseStatus, 'Ошибка применения: ' + err.message, 'error');
        }
      });
    }

    async refreshFolderCounts() {
      if (this.currentTab === 'folders' && this.modalBackdrop?.classList.contains('open')) {
        const folders = await db.getAllFolders();
        const prompts = await db.getUserPrompts();
        this.renderFolderList(folders, prompts);
      }
      this.renderSidebarTreeContent();
    }

    navigateToPrompt(id) {
      if (!id) return;
      const targetUrl = `https://aistudio.google.com/prompts/${id}`;
      if (window.location.href !== targetUrl) {
        window.location.href = targetUrl;
      }
    }

    // -----------------------------------------------------------------------
    // CLOUD SYNC ACTIONS & DIALOGS
    // -----------------------------------------------------------------------
    async handleDrivePush() {
      try {
        this.updateCloudStatus('Сохранение на Google Диск...', 'syncing');

        const res = await driveSync.pushToDrive((status) => {
          this.updateCloudStatus(status, 'syncing');
        }, true);

        const folderCount = res?.folderCount ?? 0;
        const promptCount = res?.promptCount ?? 0;
        const assignedCount = res?.assignedCount ?? 0;

        let details = `Папок: ${folderCount}\nДиалогов в базе: ${promptCount}`;
        if (folderCount > 0) {
          details += ` (привязано к папкам: ${assignedCount})`;
        } else {
          details += ` (все диалоги в общем списке, папки еще не созданы)`;
        }

        this.updateCloudStatus('Все изменения сохранены в облаке', 'saved');
        if (this.currentTab === 'settings') this.renderTabContent();

        alert(`✅ Успешно сохранено на Google Диск!\n\n${details}\n\nФайл синхронизации сохранен в папке Google AI Studio на вашем Google Диске.`);
      } catch (err) {
        console.error('[AIS Enhancer] Drive push error:', err);
        alert(`❌ Ошибка сохранения на Google Диск: ${err.message}`);
        this.updateCloudStatus('Ошибка синхронизации', 'error');
      }
    }

    async handleDrivePull() {
      try {
        this.updateCloudStatus('Загрузка с Google Диска...', 'syncing');

        const res = await driveSync.pullFromDrive((status) => {
          this.updateCloudStatus(status, 'syncing');
        });

        const folderCount = res?.folderCount ?? 0;
        const promptCount = res?.promptCount ?? 0;
        alert(`✅ Успешно загружено с Google Диска!\n\nИмпортировано папок: ${folderCount}\nИмпортировано диалогов: ${promptCount}\n\nБаза данных и поиск полностью обновлены.`);
        this.updateCloudStatus('Все изменения сохранены в облаке', 'saved');
        this.renderTabContent();
      } catch (err) {
        console.error('[AIS Enhancer] Drive pull error:', err);
        alert(`❌ Ошибка загрузки с Google Диска: ${err.message}`);
        this.updateCloudStatus('Ошибка синхронизации', 'error');
      }
    }

    async checkCloudSyncOnLoad() {
      const autoPull = GM_getValue('ais_autopull_start', true);
      if (!autoPull) return;

      setTimeout(async () => {
        try {
          const syncId = await driveSync.findSyncPromptId();
          if (!syncId) return;

          const rawData = await apiClient.fetchRawPrompt(syncId);
          const data = AISParser.extractSyncPayloadData(rawData);
          if (data) {
            const localTimestamp = GM_getValue('ais_last_sync_timestamp', 0);
            if (data.syncTimestamp && data.syncTimestamp > localTimestamp + 30000) {
              console.log('[AIS Enhancer] Newer cloud sync found on Google Drive. Auto-applying...');
              this.updateCloudStatus('☁️ Синхронизация с облаком...', 'syncing');
              await driveSync.pullFromDrive();
              console.log('[AIS Enhancer] Cloud sync auto-applied successfully.');
            }
          }
        } catch (e) {
          console.warn('[AIS Enhancer] Background cloud sync check error:', e);
        }
      }, 4000);
    }

    // -----------------------------------------------------------------------
    // SIDEBAR & LIBRARY INTEGRATION
    // -----------------------------------------------------------------------
    observeNavigation() {
      setInterval(() => {
        // 1. Sidebar integration (applicable on all pages where left nav exists)
        this.ensureSidebarIntegration();

        // 2. Native settings menu integration
        this.observeNativeSettingsMenu();

        // 3. Library page specific integration
        const isLibrary = isLibraryPage();
        const launcher = document.getElementById('ais-launcher-btn');
        if (isLibrary) {
          // Hide floating launcher on Library page to keep UI clean and uncluttered
          if (launcher) launcher.style.display = 'none';
          this.refreshLibraryIntegration();
        } else {
          if (launcher) launcher.style.display = '';
          const topBar = document.getElementById('ais-lib-top-bar');
          if (topBar) topBar.remove();
          const searchWrapper = document.getElementById('ais-search-wrapper');
          if (searchWrapper) {
            const sb = searchWrapper.querySelector('ms-library-search-bar');
            if (sb && searchWrapper.parentElement) {
              searchWrapper.parentElement.insertBefore(sb, searchWrapper);
            }
            searchWrapper.remove();
          }
          const driveDot = document.getElementById('ais-cloud-drive-dot');
          if (driveDot) driveDot.style.display = 'none';
        }
      }, 800);
    }

    applySidebarToggle(key, value) {
      const storageKeys = {
        showBuildManage: 'ais_show_build_manage',
        showExploreModalities: 'ais_show_explore_modalities',
        showFolderTags: 'ais_show_folder_tags',
      };
      this[key] = value;
      GM_setValue(storageKeys[key], value);
      if (key === 'showFolderTags') {
        const table = document.querySelector(SEL_TABLE);
        if (table) this.applyLibraryFilter(table, true);
        return;
      }
      const nav = document.querySelector(SEL_NAV);
      if (nav) {
        if (key === 'showBuildManage') this.applyBuildManageVisibility(nav);
        else this.applyExploreModalitiesVisibility(nav);
      }
      this.adjustTreeElasticHeight();
    }

    ensureSidebarIntegration() {
      const navContainer = document.querySelector(SEL_NAV);
      if (!navContainer) return;

      // 1. Apply visibility of BUILD/MANAGE and EXPLORE modality items
      this.applyBuildManageVisibility(navContainer);
      this.applyExploreModalitiesVisibility(navContainer);

      // 2. Mount folder tree under History in EXPLORE
      this.ensureSidebarFolderTree(navContainer);
    }

    applyExploreModalitiesVisibility(navContainer) {
      const modalityNav = navContainer.querySelector('ms-playground-modality-nav');
      if (!modalityNav) return;
      const shouldHide = !this.showExploreModalities;
      const items = modalityNav.querySelectorAll('a.playground-modality-item, a[href*="/prompts/new_chat"]');
      items.forEach((el) => {
        const href = el.getAttribute('href') || '';
        const text = (el.textContent || '').trim();
        if (href.includes('/library')) return;
        const isPlayground = el.classList.contains('playground-link') || /playground/i.test(text);
        if (isPlayground) {
          el.style.display = '';
          return;
        }
        el.style.display = shouldHide ? 'none' : '';
      });
    }

    applyBuildManageVisibility(navContainer) {
      const headers = navContainer.querySelectorAll('.section-header, div[role="heading"]');
      headers.forEach((header) => {
        const text = header.textContent.trim().toUpperCase();
        if (text === 'BUILD' || text === 'MANAGE') {
          const shouldHide = !this.showBuildManage;
          header.style.display = shouldHide ? 'none' : '';

          let sibling = header.nextElementSibling;
          while (sibling && !sibling.classList.contains('section-header') && sibling.id !== 'ais-sidebar-folder-tree') {
            sibling.style.display = shouldHide ? 'none' : '';
            sibling = sibling.nextElementSibling;
          }
        }
      });
    }

    observeNativeSettingsMenu() {
      if (this._nativeMenuObserved) {
        this._scanSettingsMenus?.();
        return;
      }
      this._nativeMenuObserved = true;

      const injectIntoMenu = (menuPanel) => {
        if (!menuPanel || menuPanel.classList.contains('ais-native-menu-injected')) return;
        const content = menuPanel.querySelector('.mat-mdc-menu-content, div[role="menu"]');
        if (!content) return;

        menuPanel.classList.add('ais-native-menu-injected');

        const closeNativeMenu = () => {
          const backdrop = document.querySelector('.cdk-overlay-backdrop');
          if (backdrop) backdrop.click();
        };

        const container = document.createElement('div');
        container.className = 'ais-native-menu-section';
        container.innerHTML = `
          <div class="ais-native-menu-divider" role="separator"></div>
          <div class="ais-native-menu-header">AI Studio Enhancer v${SCRIPT_VERSION}</div>
          <div class="ais-native-menu-item" id="ais-native-opt-search">
            <span class="ais-native-menu-icon">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
            </span>
            <span>Полнотекстовый поиск</span>
          </div>
          <div class="ais-native-menu-item" id="ais-native-opt-folders">
            <span class="ais-native-menu-icon">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
            </span>
            <span>Управление папками</span>
          </div>
          <div class="ais-native-menu-item" id="ais-native-opt-settings">
            <span class="ais-native-menu-icon">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM19 18H6c-2.21 0-4-1.79-4-4 0-2.05 1.53-3.76 3.56-3.97l1.07-.11.5-.95C8.08 7.14 9.94 6 12 6c2.62 0 4.88 1.86 5.39 4.43l.3 1.5 1.53.11c1.56.1 2.78 1.41 2.78 2.96 0 1.65-1.35 3-3 3z"/></svg>
            </span>
            <span>Google Drive и Синхронизация</span>
          </div>
          <div class="ais-native-menu-item" id="ais-native-opt-catalog">
            <span class="ais-native-menu-icon">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-7 14l-5-5 1.41-1.41L12 14.17l4.59-4.58L18 11l-6 6z"/></svg>
            </span>
            <span>AI-каталогизация диалогов</span>
          </div>
          <label class="ais-native-menu-toggle">
            <span>Показать BUILD/MANAGE в меню</span>
            <input type="checkbox" id="ais-native-toggle-bm" ${this.showBuildManage ? 'checked' : ''} />
          </label>
          <label class="ais-native-menu-toggle">
            <span>Показать Images/Video/Audio/Decisions</span>
            <input type="checkbox" id="ais-native-toggle-modalities" ${this.showExploreModalities ? 'checked' : ''} />
          </label>
          <label class="ais-native-menu-toggle">
            <span>Показать теги папок в списке</span>
            <input type="checkbox" id="ais-native-toggle-folder-tags" ${this.showFolderTags ? 'checked' : ''} />
          </label>
          <div class="ais-native-menu-divider" role="separator"></div>
          <a class="ais-native-menu-item" href="https://aistudio.google.com/apikey" id="ais-native-opt-apikey">
            <span class="ais-native-menu-icon">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12.65 10C11.83 7.67 9.61 6 7 6c-3.31 0-6 2.69-6 6s2.69 6 6 6c2.61 0 4.83-1.67 5.65-4H17v4h4v-4h2v-4H12.65zM7 14c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z"/></svg>
            </span>
            <span>Get API key</span>
          </a>
          <a class="ais-native-menu-item" href="https://aistudio.google.com/tune" id="ais-native-opt-tune">
            <span class="ais-native-menu-icon">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm0-14c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm0 10c-2.21 0-4-1.79-4-4s1.79-4 4-4 4 1.79 4 4-1.79 4-4 4zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/></svg>
            </span>
            <span>Model Tuning</span>
          </a>
        `;

        content.appendChild(container);

        container.querySelector('#ais-native-opt-search')?.addEventListener('click', () => {
          closeNativeMenu();
          this.currentTab = 'search';
          this.openModal();
        });
        container.querySelector('#ais-native-opt-folders')?.addEventListener('click', () => {
          closeNativeMenu();
          this.currentTab = 'folders';
          this.openModal();
        });
        container.querySelector('#ais-native-opt-settings')?.addEventListener('click', () => {
          closeNativeMenu();
          this.currentTab = 'settings';
          this.openModal();
        });
        container.querySelector('#ais-native-opt-catalog')?.addEventListener('click', async () => {
          closeNativeMenu();
          this.currentTab = 'settings';
          await this.openModal();
          setTimeout(() => {
            document.getElementById('ais-catalog-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 80);
        });
        container.querySelector('#ais-native-toggle-bm')?.addEventListener('change', (e) => {
          this.applySidebarToggle('showBuildManage', e.target.checked);
        });
        container.querySelector('#ais-native-toggle-modalities')?.addEventListener('change', (e) => {
          this.applySidebarToggle('showExploreModalities', e.target.checked);
        });
        container.querySelector('#ais-native-toggle-folder-tags')?.addEventListener('change', (e) => {
          this.applySidebarToggle('showFolderTags', e.target.checked);
        });
      };

      const scanPanels = () => {
        const panels = document.querySelectorAll('.cdk-overlay-container .mat-mdc-menu-panel:not(.ais-native-menu-injected)');
        panels.forEach((p) => {
          const text = (p.textContent || '').toLowerCase();
          if (text.includes('products and apps') || text.includes('google antigravity')) return;
          const isMainSettingsMenu =
            p.classList.contains('settings-menu') ||
            !!p.querySelector('[data-test-id="user-settings-menu"]') ||
            text.includes('user settings') ||
            text.includes('privacy policy') ||
            text.includes('terms of service') ||
            text.includes('send feedback') ||
            text.includes('theme') ||
            text.includes('тема') ||
            text.includes('keyboard') ||
            text.includes('shortcuts');
          if (isMainSettingsMenu) {
            injectIntoMenu(p);
          }
        });
      };

      this._scanSettingsMenus = scanPanels;
      scanPanels();

      let scanTimer = null;
      const scheduleScan = () => {
        if (scanTimer) return;
        scanTimer = setTimeout(() => {
          scanTimer = null;
          scanPanels();
        }, 120);
      };

      const observer = new MutationObserver(() => {
        scheduleScan();
      });

      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }

    async ensureSidebarFolderTree(navContainer) {
      let treeContainer = document.getElementById('ais-sidebar-folder-tree');

      // Find History item specifically in EXPLORE section, avoiding Playground (/prompts/new_chat)
      let historyItem = null;
      const links = navContainer.querySelectorAll('a, .flat-left-nav a, ms-button-borderless');
      for (const el of links) {
        const text = el.textContent.trim();
        const href = el.getAttribute('href') || '';
        if (el.classList.contains('playground-link') || href.includes('new_chat')) continue;
        if (text === 'History' || text === 'История' || href.endsWith('/library') || href.endsWith('/prompts')) {
          historyItem = el.closest('a') || el;
          break;
        }
      }

      if (!historyItem) {
        const headers = navContainer.querySelectorAll('.section-header');
        for (const h of headers) {
          if (h.textContent.trim().toUpperCase() === 'EXPLORE') {
            let sib = h.nextElementSibling;
            while (sib && !sib.classList.contains('section-header')) {
              const txt = sib.textContent.trim();
              if (txt.includes('History') || txt.includes('История')) {
                historyItem = sib;
                break;
              }
              sib = sib.nextElementSibling;
            }
            break;
          }
        }
      }

      if (!historyItem) return;

      if (!treeContainer) {
        treeContainer = document.createElement('div');
        treeContainer.id = 'ais-sidebar-folder-tree';
        treeContainer.className = 'ais-sidebar-folder-tree';
        treeContainer.innerHTML = `
          <div class="ais-sb-header">
            <div class="ais-sb-filter-wrapper">
              <input type="text" id="ais-sb-filter-input" class="ais-sb-filter-input" placeholder="Поиск папок..." />
              <button id="ais-sb-filter-clear" class="ais-sb-clear-btn" title="Очистить поиск">
                <svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
              </button>
            </div>
            <button id="ais-sb-btn-add" class="ais-sb-icon-btn" title="Создать новую папку (или ПКМ)">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
            </button>
          </div>
          <div id="ais-sb-tree-content" class="ais-sb-list-wrap"></div>
        `;

        historyItem.insertAdjacentElement('afterend', treeContainer);

        const filterInput = treeContainer.querySelector('#ais-sb-filter-input');
        const filterClear = treeContainer.querySelector('#ais-sb-filter-clear');
        if (filterInput) {
          filterInput.addEventListener('input', (e) => {
            this.sidebarFolderFilterQuery = e.target.value.toLowerCase().trim();
            if (filterClear) {
              filterClear.style.display = this.sidebarFolderFilterQuery ? 'flex' : 'none';
            }
            this.renderSidebarTreeContent();
          });
          filterInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
              filterInput.value = '';
              this.sidebarFolderFilterQuery = '';
              if (filterClear) filterClear.style.display = 'none';
              this.renderSidebarTreeContent();
            }
          });
        }

        if (filterClear) {
          filterClear.addEventListener('click', () => {
            if (filterInput) {
              filterInput.value = '';
              filterInput.focus();
            }
            this.sidebarFolderFilterQuery = '';
            filterClear.style.display = 'none';
            this.renderSidebarTreeContent();
          });
        }

        const btnAdd = treeContainer.querySelector('#ais-sb-btn-add');
        if (btnAdd) {
          btnAdd.addEventListener('click', async (e) => {
            e.stopPropagation();
            const newFolder = await this._promptCreateFolder(null);
            if (newFolder) {
              await this.onFolderSelected(newFolder.id);
            }
          });
        }

        // F2 key to rename selected folder
        if (!this._f2Bound) {
          this._f2Bound = true;
          document.addEventListener('keydown', async (e) => {
            if (e.key === 'F2') {
              const activeNode = document.querySelector('.ais-sb-node.active');
              const folderId = activeNode?.getAttribute('data-tree-id');
              if (folderId && folderId !== 'all' && folderId !== 'unassigned') {
                e.preventDefault();
                const folders = await db.getAllFolders();
                const current = folders.find((f) => f.id === folderId);
                if (await this._promptRenameFolder(current)) {
                  await this.renderSidebarTreeContent();
                  await this.renderBreadcrumbs();
                }
              }
            }
          });
        }

        if (!this._resizeBound) {
          this._resizeBound = true;
          window.addEventListener('resize', () => this.adjustTreeElasticHeight());
        }

        await this.renderSidebarTreeContent();
      } else {
        // Ensure treeContainer is always placed directly after historyItem
        if (treeContainer.previousElementSibling !== historyItem) {
          historyItem.insertAdjacentElement('afterend', treeContainer);
        }
        const content = treeContainer.querySelector('#ais-sb-tree-content');
        if (content && content.children.length === 0) {
          await this.renderSidebarTreeContent();
        }
      }

      this.adjustTreeElasticHeight();
    }

    adjustTreeElasticHeight() {
      const content = document.getElementById('ais-sb-tree-content');
      if (!content) return;
      const rect = content.getBoundingClientRect();
      const footerCandidates = document.querySelectorAll(
        'div.bottom-actions, ms-navbar-footer, ms-account-switcher, .account-switcher-button, nav ms-nav-footer, .nav-footer'
      );
      let bottomLimit = window.innerHeight - 20;
      footerCandidates.forEach((el) => {
        const bRect = el.getBoundingClientRect();
        if (bRect.height > 0 && bRect.top > rect.top + 60) {
          bottomLimit = Math.min(bottomLimit, bRect.top - 12);
        }
      });
      const calculatedHeight = Math.max(100, Math.floor(bottomLimit - rect.top));
      content.style.maxHeight = `${calculatedHeight}px`;
    }

    async renderSidebarTreeContent() {
      const content = document.getElementById('ais-sb-tree-content');
      if (!content) return;

      const folders = await db.getAllFolders();
      const prompts = await db.getUserPrompts();

      const totalCount = prompts.length;
      const unassignedCount = AISFolderManager.getUnsortedPrompts(folders, prompts).length;
      const folderTree = AISFolderManager.buildFolderTree(folders, prompts);

      let html = '';

      // 1. Root: All prompts
      const isAllActive = this.libSelectedFolderId === 'all';
      html += `
        <div class="ais-sb-node ${isAllActive ? 'active' : ''}" data-tree-id="all">
          <span class="ais-sb-chevron-spacer"></span>
          <span class="ais-sb-icon">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
          </span>
          <span class="ais-sb-name">Все диалоги</span>
          <span class="ais-sb-count">${totalCount}</span>
        </div>
      `;

      // 2. Unassigned
      const isUnassignedActive = this.libSelectedFolderId === 'unassigned';
      html += `
        <div class="ais-sb-node ${isUnassignedActive ? 'active' : ''}" data-tree-id="unassigned">
          <span class="ais-sb-chevron-spacer"></span>
          <span class="ais-sb-icon">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
          </span>
          <span class="ais-sb-name">Без папки</span>
          <span class="ais-sb-count">${unassignedCount}</span>
        </div>
      `;

      // 3. Recursive folder tree: Clean typography, NO dots, NO hover buttons
      const renderNodes = (nodes, depth = 0) => {
        for (const node of nodes) {
          const matchesQuery = !this.sidebarFolderFilterQuery || node.name.toLowerCase().includes(this.sidebarFolderFilterQuery);
          const hasChildren = node.children && node.children.length > 0;
          const isExpanded = this.expandedFolderIds.has(node.id) || !!this.sidebarFolderFilterQuery;
          const isActive = this.libSelectedFolderId === node.id;
          const indentPx = depth * 12 + 6;

          if (matchesQuery) {
            html += `
              <div class="ais-sb-node ${isActive ? 'active' : ''}" data-tree-id="${node.id}" style="padding-left: ${indentPx}px;">
                ${hasChildren ? `
                  <span class="ais-sb-chevron ${isExpanded ? 'expanded' : ''}" data-chevron-id="${node.id}">▶</span>
                ` : `
                  <span class="ais-sb-chevron-spacer"></span>
                `}
                <span class="ais-sb-name">${AISFolderManager.escapeHtml(node.name)}</span>
                <span class="ais-sb-count">${node.totalCount}</span>
              </div>
            `;
          }

          if (hasChildren && (isExpanded || !matchesQuery)) {
            renderNodes(node.children, depth + 1);
          }
        }
      };

      renderNodes(folderTree, 0);
      content.innerHTML = html;

      // Event handlers: node click
      content.querySelectorAll('.ais-sb-node[data-tree-id]').forEach((nodeEl) => {
        nodeEl.addEventListener('click', (e) => {
          if (e.target.closest('.ais-sb-chevron')) return;
          const fId = nodeEl.getAttribute('data-tree-id');
          this.onFolderSelected(fId);
        });
      });

      // Chevron click
      content.querySelectorAll('.ais-sb-chevron[data-chevron-id]').forEach((chEl) => {
        chEl.addEventListener('click', (e) => {
          e.stopPropagation();
          const fId = chEl.getAttribute('data-chevron-id');
          if (this.expandedFolderIds.has(fId)) {
            this.expandedFolderIds.delete(fId);
          } else {
            this.expandedFolderIds.add(fId);
          }
          this.renderSidebarTreeContent();
        });
      });

      // Context menu on Right Click (ПКМ)
      content.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const nodeEl = e.target.closest('.ais-sb-node');
        const folderId = nodeEl ? nodeEl.getAttribute('data-tree-id') : null;
        this.openFolderContextMenu(e.clientX, e.clientY, folderId, folders);
      };

      this.adjustTreeElasticHeight();
    }

    openFolderContextMenu(x, y, folderId, folders) {
      const oldMenu = document.getElementById('ais-folder-context-menu');
      if (oldMenu) oldMenu.remove();

      const current = folders.find((f) => f.id === folderId);
      const isCustomFolder = !!current;

      const menu = document.createElement('div');
      menu.id = 'ais-folder-context-menu';
      menu.className = 'ais-folder-context-menu';

      if (isCustomFolder) {
        menu.innerHTML = `
          <div class="ais-context-item" id="ais-ctx-add-sub">
            <span class="ais-context-icon">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
            </span>
            <span>Создать подпапку</span>
          </div>
          <div class="ais-context-item" id="ais-ctx-rename">
            <span class="ais-context-icon">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
            </span>
            <span>Переименовать (F2)</span>
          </div>
          <div class="ais-context-item" id="ais-ctx-color">
            <span class="ais-context-icon">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M12 3c-4.97 0-9 4.03-9 9 0 2.12.74 4.07 1.97 5.61L4.35 19.4c-.39.39-.39 1.02 0 1.41.39.39 1.02.39 1.41 0l1.9-1.9C9.31 19.57 10.6 20 12 20c4.97 0 9-4.03 9-9s-4.03-9-9-9zm0 15c-1.12 0-2.16-.32-3.05-.87l2.34-2.34c.39-.39.39-1.02 0-1.41s-1.02-.39-1.41 0l-2.34 2.34C6.98 14.83 6.66 13.79 6.66 12.67c0-2.94 2.39-5.33 5.34-5.33s5.33 2.39 5.33 5.33-2.39 5.33-5.33 5.33z"/></svg>
            </span>
            <span>Изменить цвет</span>
          </div>
          <div class="ais-context-divider"></div>
          <div class="ais-context-item danger" id="ais-ctx-delete">
            <span class="ais-context-icon">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
            </span>
            <span>Удалить папку</span>
          </div>
        `;
      } else {
        menu.innerHTML = `
          <div class="ais-context-item" id="ais-ctx-new-folder">
            <span class="ais-context-icon">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
            </span>
            <span>Новая папка</span>
          </div>
          <div class="ais-context-item" id="ais-ctx-refresh">
            <span class="ais-context-icon">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
            </span>
            <span>Обновить дерево</span>
          </div>
          <div class="ais-context-divider"></div>
          <div class="ais-context-item" id="ais-ctx-open-search">
            <span class="ais-context-icon">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
            </span>
            <span>Поиск диалогов</span>
          </div>
        `;
      }

      document.body.appendChild(menu);

      const rect = menu.getBoundingClientRect();
      const posX = Math.min(x, window.innerWidth - rect.width - 10);
      const posY = Math.min(y, window.innerHeight - rect.height - 10);
      menu.style.left = `${posX}px`;
      menu.style.top = `${posY}px`;

      const closeMenu = () => {
        menu.remove();
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onKeyDown);
      };

      const onDocClick = (e) => {
        if (!menu.contains(e.target)) closeMenu();
      };
      const onKeyDown = (e) => {
        if (e.key === 'Escape') closeMenu();
      };

      setTimeout(() => {
        document.addEventListener('click', onDocClick);
        document.addEventListener('keydown', onKeyDown);
      }, 50);

      menu.querySelector('#ais-ctx-add-sub')?.addEventListener('click', async () => {
        closeMenu();
        const newSub = await this._promptCreateFolder(current.id, current.name, current.color || DEFAULT_FOLDER_COLOR);
        if (newSub) {
          this.expandedFolderIds.add(current.id);
          await this.onFolderSelected(newSub.id);
        }
      });

      menu.querySelector('#ais-ctx-rename')?.addEventListener('click', async () => {
        closeMenu();
        if (await this._promptRenameFolder(current)) {
          await this.renderSidebarTreeContent();
          await this.renderBreadcrumbs();
        }
      });

      menu.querySelector('#ais-ctx-color')?.addEventListener('click', async () => {
        closeMenu();
        const newColor = prompt('Цвет папки (HEX, например #1a73e8, #ea4335, #34a853, #fbbc04):', current.color || DEFAULT_FOLDER_COLOR);
        if (newColor && newColor.trim()) {
          await AISFolderManager.setFolderColor(current.id, newColor.trim());
          await this.renderSidebarTreeContent();
        }
      });

      menu.querySelector('#ais-ctx-delete')?.addEventListener('click', async () => {
        closeMenu();
        if (await this._confirmDeleteFolder(current)) {
          if (this.libSelectedFolderId === current.id) {
            this.libSelectedFolderId = 'all';
          }
          await this.onFolderSelected(this.libSelectedFolderId);
        }
      });

      menu.querySelector('#ais-ctx-new-folder')?.addEventListener('click', async () => {
        closeMenu();
        const newFolder = await this._promptCreateFolder(null);
        if (newFolder) {
          await this.onFolderSelected(newFolder.id);
        }
      });

      menu.querySelector('#ais-ctx-refresh')?.addEventListener('click', async () => {
        closeMenu();
        await this.renderSidebarTreeContent();
      });

      menu.querySelector('#ais-ctx-open-search')?.addEventListener('click', () => {
        closeMenu();
        this.currentTab = 'search';
        this.openModal();
      });
    }

    async onFolderSelected(folderId) {
      this.libSelectedFolderId = folderId;
      await this.renderSidebarTreeContent();

      const isLibrary = isLibraryPage();
      if (isLibrary) {
        const table = document.querySelector(SEL_TABLE);
        await this.renderBreadcrumbs();
        if (table) {
          await this.applyLibraryFilter(table, true);
        }
      } else {
        window.location.href = '/library';
      }
    }



    async refreshLibraryIntegration() {
      const isLibrary = isLibraryPage();
      if (!isLibrary) return;

      const table = document.querySelector(SEL_TABLE);
      if (!table) return;

      // 1. Ensure Cloud Status Dot in the top toolbar
      this.ensureCloudStatusWidget();

      // 2. Ensure native search hook is active on the search input
      this.ensureNativeSearchHook();

      // 3. Ensure Library Top Bar (Breadcrumbs & Search Count Badge) above table
      this.ensureLibraryTopBar(table);

      // 4. Apply current filters
      await this.applyLibraryFilter(table);
    }

    ensureCloudStatusWidget() {
      // Locate ms-library-search-bar (the top-level search component in toolbar)
      const searchBar = document.querySelector('ms-library-search-bar') ||
                        document.querySelector('ms-input-field')?.closest('ms-library-search-bar') ||
                        document.querySelector('div.input-container')?.closest('ms-library-search-bar');

      const toolbarRow = searchBar?.parentElement || document.querySelector('.toggle-group')?.parentElement;

      let driveDot = document.getElementById('ais-cloud-drive-dot');
      if (!driveDot) {
        const hasSync = !!GM_getValue('ais_last_sync_timestamp', null);
        const initState = driveSync.lastSyncStatus === 'error' ? 'error' :
                          driveSync.lastSyncStatus === 'syncing' ? 'syncing' :
                          (driveSync.lastSyncStatus === 'saved' || hasSync) ? 'saved' : 'idle';
        const initTitle = initState === 'saved' ? 'Синхронизировано' :
                          initState === 'syncing' ? 'Синхронизация...' :
                          initState === 'error' ? 'Ошибка синхронизации' :
                          'Синхронизация еще не выполнялась';
        driveDot = document.createElement('span');
        driveDot.id = 'ais-cloud-drive-dot';
        driveDot.className = 'ais-cloud-drive-dot ' + initState;
        driveDot.title = `Google Drive: ${initTitle} (кликните для настроек)`;
        driveDot.addEventListener('click', (e) => {
          e.stopPropagation();
          this.currentTab = 'settings';
          this.openModal();
        });
      }

      // Ensure parent toolbar row does NOT wrap items to a second row
      if (toolbarRow) {
        toolbarRow.style.flexWrap = 'nowrap';
        toolbarRow.style.alignItems = 'center';
        toolbarRow.style.overflow = 'visible';
        const headerActions = toolbarRow.querySelector('.header-actions');
        if (headerActions) {
          headerActions.style.marginLeft = 'auto';
          headerActions.style.flexShrink = '0';
        }
      }

      // Position the dot and mount scope filters directly under searchBar
      if (searchBar) {
        let searchWrapper = document.getElementById('ais-search-wrapper');
        if (!searchWrapper) {
          searchWrapper = document.createElement('div');
          searchWrapper.id = 'ais-search-wrapper';
          searchWrapper.className = 'ais-search-wrapper';
          searchBar.parentElement.insertBefore(searchWrapper, searchBar);
          searchWrapper.appendChild(searchBar);
        } else if (searchBar.parentElement !== searchWrapper) {
          searchWrapper.insertBefore(searchBar, searchWrapper.firstChild);
        }

        let scopeRow = document.getElementById('ais-lib-scope-strip');
        if (!scopeRow) {
          scopeRow = document.createElement('div');
          scopeRow.id = 'ais-lib-scope-strip';
          scopeRow.className = 'ais-scope-dots-row';
          scopeRow.innerHTML = `
            <span class="ais-scope-dots-label">Искать в:</span>
            <button type="button" class="ais-scope-dot-btn ${this.searchScopes.searchTitle ? 'active' : ''}" data-scope="searchTitle" title="Искать в заголовках диалогов">
              <span class="ais-scope-indicator-dot"></span>
              <span>Заголовок</span>
            </button>
            <button type="button" class="ais-scope-dot-btn ${this.searchScopes.searchUser ? 'active' : ''}" data-scope="searchUser" title="Искать в сообщениях пользователя">
              <span class="ais-scope-indicator-dot"></span>
              <span>Промпты</span>
            </button>
            <button type="button" class="ais-scope-dot-btn ${this.searchScopes.searchModel ? 'active' : ''}" data-scope="searchModel" title="Искать в ответах Gemini">
              <span class="ais-scope-indicator-dot"></span>
              <span>Ответы Gemini</span>
            </button>
            <button type="button" class="ais-scope-dot-btn ${this.searchScopes.searchThought ? 'active' : ''}" data-scope="searchThought" title="Искать в блоках размышлений">
              <span class="ais-scope-indicator-dot"></span>
              <span>Размышления</span>
            </button>
          `;
          searchWrapper.appendChild(scopeRow);
          const table = document.querySelector(SEL_TABLE);
          this.setupScopeStripEvents(scopeRow, table);
        } else if (scopeRow.parentElement !== searchWrapper) {
          searchWrapper.appendChild(scopeRow);
        }

        const targetBefore = searchWrapper;
        if (driveDot.nextElementSibling !== targetBefore) {
          targetBefore.insertAdjacentElement('beforebegin', driveDot);
        }
      } else if (toolbarRow && !driveDot.parentElement) {
        toolbarRow.appendChild(driveDot);
      }
    }

    ensureLibraryTopBar(table) {
      let topBar = document.getElementById('ais-lib-top-bar');
      if (!topBar) {
        topBar = document.createElement('div');
        topBar.id = 'ais-lib-top-bar';
        topBar.className = 'ais-lib-top-bar';
        topBar.innerHTML = `
          <div class="ais-breadcrumbs-line" id="ais-lib-breadcrumbs-line"></div>
        `;
        if (table.parentElement) {
          table.parentElement.insertBefore(topBar, table);
        }
      }
      this.renderBreadcrumbs();
    }

    setupScopeStripEvents(scopeStrip, table) {
      if (!scopeStrip) return;
      const buttons = scopeStrip.querySelectorAll('.ais-scope-dot-btn');
      buttons.forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const scopeKey = btn.getAttribute('data-scope');
          if (!scopeKey) return;
          this.setSearchScope(scopeKey, !this.searchScopes[scopeKey]);

          const targetTable = table || document.querySelector(SEL_TABLE);
          const searchInput = findSearchInput();
          const query = (searchInput?.value || this.libSearchQuery || '').trim();
          if (query && targetTable) {
            await this.triggerDeepSearch(query, targetTable);
          }
        });
      });
    }

    ensureNativeSearchHook() {
      const searchInput = findSearchInput();
      if (!searchInput || searchInput._ais_hooked) return;

      searchInput._ais_hooked = true;

      searchInput.addEventListener('input', (e) => {
        e.stopImmediatePropagation();
        clearTimeout(this.libSearchTimeout);
        const query = searchInput.value.trim();

        this.libSearchTimeout = setTimeout(async () => {
          const table = document.querySelector(SEL_TABLE);
          await this.triggerDeepSearch(query, table);
        }, 150);
      }, true);

      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          searchInput.value = '';
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
    }

    updateNativeSearchStatusBadge(count, query = '') {
      let badge = document.getElementById('ais-lib-search-status-badge');
      const topBar = document.getElementById('ais-lib-top-bar');
      const container = topBar || document.querySelector('div.input-container, .input-wrapper');
      if (!container) return;

      if (count === null || !query) {
        if (badge) badge.remove();
        return;
      }

      if (!badge) {
        badge = document.createElement('div');
        badge.id = 'ais-lib-search-status-badge';
        badge.className = 'ais-lib-search-badge';
        container.appendChild(badge);
      } else if (badge.parentElement !== container) {
        container.appendChild(badge);
      }

      badge.innerHTML = `
        <span>Найдено: <b>${count}</b></span>
        <button id="ais-lib-clear-search-btn" title="Сбросить поиск" style="background:none;border:none;color:#9aa0a6;cursor:pointer;font-size:12px;margin-left:4px;padding:0;line-height:1;">✕</button>
      `;

      badge.querySelector('#ais-lib-clear-search-btn')?.addEventListener('click', () => {
        const searchInput = findSearchInput();
        if (searchInput) {
          searchInput.value = '';
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
    }

    async triggerDeepSearch(query, table) {
      this.libSearchQuery = (query || '').trim();

      if (this.libSearchQuery) {
        const results = await AISSearchEngine.search(this.libSearchQuery, this.searchScopes);
        this.libSearchResults = new Map(results.map((r) => [r.id, r]));
        this.updateNativeSearchStatusBadge(results.length, this.libSearchQuery);
      } else {
        this.libSearchResults = null;
        this.updateNativeSearchStatusBadge(null);
      }

      if (table) {
        await this.applyLibraryFilter(table, true);
      }
    }

    async renderBreadcrumbs() {
      const line = document.getElementById('ais-lib-breadcrumbs-line');
      if (!line) return;

      const folders = await db.getAllFolders();
      let html = `<span class="ais-breadcrumb-item ${this.libSelectedFolderId === 'all' ? 'current' : ''}" data-crumb-id="all">Все диалоги</span>`;

      if (this.libSelectedFolderId === 'unassigned') {
        html += ` <span class="ais-breadcrumb-sep">/</span> <span class="ais-breadcrumb-item current">Без папки</span>`;
      } else if (this.libSelectedFolderId !== 'all') {
        const path = AISFolderManager.getFolderPath(this.libSelectedFolderId, folders);
        for (let i = 0; i < path.length; i++) {
          const p = path[i];
          const isLast = i === path.length - 1;
          html += ` <span class="ais-breadcrumb-sep">/</span> `;
          if (isLast) {
            html += `<span class="ais-breadcrumb-item current">${AISFolderManager.escapeHtml(p.name)}</span>`;
          } else {
            html += `<span class="ais-breadcrumb-item" data-crumb-id="${AISFolderManager.escapeHtml(p.id)}">${AISFolderManager.escapeHtml(p.name)}</span>`;
          }
        }
      }

      line.innerHTML = html;

      line.querySelectorAll('.ais-breadcrumb-item[data-crumb-id]').forEach((c) => {
        c.addEventListener('click', async () => {
          const fId = c.getAttribute('data-crumb-id');
          await this.onFolderSelected(fId);
        });
      });
    }

    async applyLibraryFilter(table, force = false) {
      if (this.isFilteringLibraryTable) return;
      const rows = table.querySelectorAll('tbody tr, tr.mat-mdc-row');
      const firstHref = rows.length > 0 ? (rows[0].querySelector('a[href*="/prompts/"]')?.getAttribute('href') || '') : '';
      const lastHref = rows.length > 1 ? (rows[rows.length - 1].querySelector('a[href*="/prompts/"]')?.getAttribute('href') || '') : firstHref;
      const resCount = this.libSearchResults ? this.libSearchResults.size : -1;
      const filterKey = `${rows.length}|${firstHref}|${lastHref}|${this.libSelectedFolderId}|${this.libSearchQuery}|${resCount}|${this.showFolderTags}|${db.changeVersion}`;

      if (!force && this._lastFilterKey === filterKey) {
        return;
      }

      this.isFilteringLibraryTable = true;

      try {
        const folders = await db.getAllFolders();
        const folderMap = new Map(folders.map((f) => [f.id, f]));
        const prompts = await db.getAllPrompts();
        const promptFolderMap = new Map(prompts.map((p) => [p.id, p.folderId]));

        let allowedFolderIds = null;
        if (this.libSelectedFolderId !== 'all' && this.libSelectedFolderId !== 'unassigned') {
          allowedFolderIds = AISFolderManager.getDescendantFolderIds(this.libSelectedFolderId, folders);
          allowedFolderIds.add(this.libSelectedFolderId);
        }

        for (const row of rows) {
          const link = row.querySelector('a[href*="/prompts/"]');
          if (!link) continue;

          const pId = extractPromptId(link.getAttribute('href'));
          if (!pId) continue;

          let matchesSearch = true;
          let searchMatchItem = null;
          if (this.libSearchQuery && this.libSearchResults) {
            searchMatchItem = this.libSearchResults.get(pId);
            matchesSearch = !!searchMatchItem;
          }

          let matchesFolder = true;
          const pFolderId = promptFolderMap.get(pId) || null;
          if (this.libSelectedFolderId === 'unassigned') {
            matchesFolder = !pFolderId || !folderMap.has(pFolderId);
          } else if (allowedFolderIds) {
            matchesFolder = pFolderId && allowedFolderIds.has(pFolderId);
          }

          if (matchesSearch && matchesFolder) {
            row.style.removeProperty('display');

            // Search snippet chip
            let snippetEl = row.querySelector('.ais-row-match-chip');
            if (searchMatchItem && searchMatchItem.snippet) {
              if (!snippetEl) {
                snippetEl = document.createElement('div');
                snippetEl.className = 'ais-row-match-chip';
                link.parentElement?.appendChild(snippetEl);
              }
              const tagLabel = AISFolderManager.escapeHtml(searchMatchItem.badge || 'Match');
              snippetEl.innerHTML = `<span class="ais-row-match-tag">${tagLabel}</span>${searchMatchItem.snippet}`;
            } else if (snippetEl) {
              snippetEl.remove();
            }

            // Folder Badge in Row (Only in "All chats" view; hidden when inside a specific folder)
            if (this.libSelectedFolderId === 'all') {
              this.ensureRowFolderBadge(row, pId, pFolderId, folders, folderMap, table);
            } else {
              this.removeRowFolderBadge(row);
            }
          } else {
            row.style.setProperty('display', 'none', 'important');
          }
        }
        this._lastFilterKey = filterKey;
      } finally {
        this.isFilteringLibraryTable = false;
      }
    }

    removeRowFolderBadge(row) {
      const badge = row.querySelector('.ais-row-folder-badge');
      if (badge) badge.remove();
    }

    ensureRowFolderBadge(row, promptId, folderId, folders, folderMap, table) {
      let badge = row.querySelector('.ais-row-folder-badge');
      let metaRight = row.querySelector('.ais-row-meta-right');

      if (!this.showFolderTags || this.libSelectedFolderId !== 'all') {
        if (badge) badge.remove();
        return;
      }

      const folder = folderMap.get(folderId);
      if (!folder) {
        if (badge) badge.remove();
        return;
      }

      const nameCell = row.querySelector('td.cdk-column-name, td.mat-column-name');
      if (!nameCell) return;

      // Locate native "Created by you" (div.sub-text.subtitle-line)
      const subText = nameCell.querySelector('.sub-text, .subtitle-line');

      // Create or ensure right metadata group
      if (!metaRight) {
        metaRight = document.createElement('div');
        metaRight.className = 'ais-row-meta-right';
        if (subText) {
          subText.parentElement.insertBefore(metaRight, subText);
          metaRight.appendChild(subText);
        } else {
          nameCell.appendChild(metaRight);
        }
      } else if (subText && subText.parentElement !== metaRight) {
        metaRight.appendChild(subText);
      }

      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'ais-row-folder-badge';
        if (subText) {
          metaRight.insertBefore(badge, subText);
        } else {
          metaRight.appendChild(badge);
        }
      } else if (badge.parentElement !== metaRight) {
        if (subText) {
          metaRight.insertBefore(badge, subText);
        } else {
          metaRight.appendChild(badge);
        }
      }

      const name = folder.name;
      const safeName = AISFolderManager.escapeHtml(name);

      badge.title = `Папка: ${name} (кликните, чтобы переместить)`;
      badge.innerHTML = `
        <span class="ais-row-folder-icon">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor">
            <path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>
          </svg>
        </span>
        <span class="ais-row-folder-name">${safeName}</span>
      `;

      if (!badge._ais_click_attached) {
        badge._ais_click_attached = true;
        badge.addEventListener('click', async (e) => {
          e.stopPropagation();
          e.preventDefault();
          await this.promptMoveFolder(promptId, folderId, folders, table);
        });
      }
    }

    async promptMoveFolder(promptId, currentFolderId, folders, table) {
      const folderNames = folders.map((f) => f.name).join('\n• ');
      const current = folders.find((f) => f.id === currentFolderId);
      const currentName = current ? current.name : '(Без папки)';

      const chosenName = prompt(
        `Переместить диалог в другую папку:\nТекущая: ${currentName}\n\nДоступные папки:\n• ${folderNames}\n\n(Введите имя существующей папки, имя новой папки или оставьте пустым для открепления):`,
        currentName
      );

      if (chosenName === null) return;

      const trimmed = chosenName.trim();
      if (!trimmed) {
        await AISFolderManager.assignPromptToFolder(promptId, null);
      } else {
        let target = folders.find((f) => f.name.toLowerCase() === trimmed.toLowerCase());
        if (!target) {
          target = await AISFolderManager.createFolder(trimmed, DEFAULT_FOLDER_COLOR, null);
        }
        await AISFolderManager.assignPromptToFolder(promptId, target.id);
      }

      await this.renderSidebarTreeContent();
      await this.renderBreadcrumbs();
      if (table) {
        await this.applyLibraryFilter(table, true);
      }
    }

    // -----------------------------------------------------------------------
    // ACTIVE CHAT HEADER INTEGRATION
    // -----------------------------------------------------------------------
    observeChatNavigation() {
      setInterval(() => {
        this.refreshDialogHeader();
      }, 1500);
    }

    async refreshDialogHeader(force = false) {
      const hasPromptPath = /\/prompts\/([a-zA-Z0-9_-]+)/.test(window.location.pathname);
      if (!hasPromptPath) {
        const existing = document.getElementById('ais-active-chat-folder-bar');
        if (existing) existing.remove();
        this.currentHeaderPromptId = null;
        this.isCreatingHeaderFolder = false;
        return;
      }

      const promptId = extractPromptId(window.location.pathname);
      if (!promptId) return;

      const titleContainer = document.querySelector('.page-title, .prompt-title-container, ms-prompt-switcher');
      if (!titleContainer) return;

      let folderBar = document.getElementById('ais-active-chat-folder-bar');
      if (!folderBar) {
        folderBar = document.createElement('div');
        folderBar.id = 'ais-active-chat-folder-bar';
        titleContainer.parentElement.appendChild(folderBar);
        force = true;
      }

      // If user is actively creating a folder or typing in the input, do not overwrite!
      if (!force && this.isCreatingHeaderFolder) {
        return;
      }
      const activeInput = document.getElementById('ais-header-folder-input');
      if (!force && activeInput && document.activeElement === activeInput) {
        return;
      }

      const promptData = await db.getPrompt(promptId);
      const folders = await db.getAllFolders();

      // Avoid unnecessary DOM rebuilds if prompt and folder have not changed
      const currentFid = promptData?.folderId || '';
      if (!force && this.currentHeaderPromptId === promptId && folderBar.dataset.folderId === currentFid && folderBar.dataset.folderCount === String(folders.length)) {
        return;
      }

      this.currentHeaderPromptId = promptId;
      folderBar.dataset.folderId = currentFid;
      folderBar.dataset.folderCount = String(folders.length);

      this.renderHeaderFolderBar(folderBar, promptId, promptData, folders);
    }

    renderHeaderFolderBar(folderBar, promptId, promptData, folders) {
      this.isCreatingHeaderFolder = false;

      const options = AISUIManager.buildFolderSelectOptions(folders, promptData?.folderId, true);
      const parentOptions = AISUIManager.buildFolderSelectOptions(folders, promptData?.folderId || '', false, '(В корень)');

      folderBar.innerHTML = `
        <span style="font-size: 14px;">📁</span>
        <span>Папка:</span>
        <div id="ais-header-folder-view" class="ais-header-folder-subgroup">
          <select id="ais-header-folder-select" title="Выбрать папку для диалога">${options}</select>
          <button id="ais-header-add-folder-btn" class="ais-header-btn-icon" title="Создать новую папку">+</button>
        </div>
        <div id="ais-header-folder-create" class="ais-header-folder-subgroup" style="display: none;">
          <input type="text" id="ais-header-folder-input" class="ais-header-folder-input" placeholder="Имя папки..." maxlength="50" />
          <select id="ais-header-parent-select" class="ais-header-parent-select" title="Родительская папка">
            ${parentOptions}
          </select>
          <button id="ais-header-folder-confirm" class="ais-header-btn-sm confirm" title="Создать и привязать">✓</button>
          <button id="ais-header-folder-cancel" class="ais-header-btn-sm cancel" title="Отмена">✕</button>
        </div>
        <span id="ais-header-folder-status" class="ais-header-folder-status" style="display: none;"></span>
      `;

      const viewGroup = folderBar.querySelector('#ais-header-folder-view');
      const createGroup = folderBar.querySelector('#ais-header-folder-create');
      const select = folderBar.querySelector('#ais-header-folder-select');
      const addBtn = folderBar.querySelector('#ais-header-add-folder-btn');
      const input = folderBar.querySelector('#ais-header-folder-input');
      const parentSelect = folderBar.querySelector('#ais-header-parent-select');
      const confirmBtn = folderBar.querySelector('#ais-header-folder-confirm');
      const cancelBtn = folderBar.querySelector('#ais-header-folder-cancel');
      const statusSpan = folderBar.querySelector('#ais-header-folder-status');

      const showStatus = (text, isSuccess = true) => {
        if (!statusSpan) return;
        statusSpan.textContent = text;
        statusSpan.style.color = isSuccess ? 'var(--ais-success)' : '#d93025';
        statusSpan.style.display = 'inline';
        setTimeout(() => {
          if (statusSpan) statusSpan.style.display = 'none';
        }, 2200);
      };

      const enterCreateMode = () => {
        this.isCreatingHeaderFolder = true;
        viewGroup.style.display = 'none';
        createGroup.style.display = 'inline-flex';
        input.value = '';
        if (parentSelect) parentSelect.value = promptData?.folderId || '';
        input.focus();
      };

      const exitCreateMode = () => {
        this.isCreatingHeaderFolder = false;
        createGroup.style.display = 'none';
        viewGroup.style.display = 'inline-flex';
        select.value = promptData?.folderId || '';
      };

      select.onchange = async (e) => {
        const val = e.target.value;
        if (val === '__NEW_FOLDER__') {
          enterCreateMode();
          return;
        }
        const newFid = val || null;
        await AISFolderManager.assignPromptToFolder(promptId, newFid);
        if (promptData) promptData.folderId = newFid;
        folderBar.dataset.folderId = newFid || '';
        showStatus('✓ Сохранено');
        this.refreshFolderCounts();
      };

      addBtn.onclick = (e) => {
        e.preventDefault();
        enterCreateMode();
      };

      cancelBtn.onclick = (e) => {
        e.preventDefault();
        exitCreateMode();
      };

      const handleConfirm = async () => {
        const name = input.value.trim();
        if (!name) {
          input.style.borderColor = '#d93025';
          setTimeout(() => {
            if (input) input.style.borderColor = 'var(--ais-primary)';
          }, 1200);
          input.focus();
          return;
        }

        try {
          confirmBtn.disabled = true;
          input.disabled = true;
          const parentId = parentSelect?.value || null;
          const newFolder = await AISFolderManager.createFolder(name, DEFAULT_FOLDER_COLOR, parentId);
          await AISFolderManager.assignPromptToFolder(promptId, newFolder.id);
          this.refreshFolderCounts();
          await this.refreshDialogHeader(true);
          showStatus('✓ Папка создана!');
        } catch (err) {
          console.error('[AIS Enhancer] Error creating folder from header:', err);
          showStatus('✕ Ошибка', false);
          exitCreateMode();
        }
      };

      confirmBtn.onclick = (e) => {
        e.preventDefault();
        handleConfirm();
      };

      input.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleConfirm();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          exitCreateMode();
        }
      };
    }
  }

  const uiManager = new AISUIManager();

  // =========================================================================
  // 9. INITIALIZATION
  // =========================================================================

  function init() {
    setupNetworkInterception();

    let uiStarted = false;
    const startUi = () => {
      if (uiStarted) return;
      uiStarted = true;
      try {
        uiManager.init();
        console.log(`[AIS Enhancer] v${SCRIPT_VERSION} initialized successfully.`);
      } catch (e) {
        console.error('[AIS Enhancer] UI initialization error:', e);
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startUi);
      window.addEventListener('load', startUi);
      // Failsafe timer: in case events fired earlier or were delayed by userscript loader
      setTimeout(startUi, 600);
    } else {
      startUi();
    }
  }

  init();
})();
