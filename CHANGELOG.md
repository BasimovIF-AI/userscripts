# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [aistudio-folders - 1.10.5] - 2026-12-26
### Fixed
- **Поиск и фильтры (`v1.10.5`):** объединены `filterOptions` и `searchScopes` с исправлением рассинхрона ключей `GM_getValue`/`GM_setValue` (`ais_search_<key>`), убран двойной вызов `highlightSnippet()` в `/library` (ломавший `<mark>`), добавлено экранирование `tagLabel` и удалён мёртвый `.replace(/^\[|\]$/g, '')`.
- **Шапка диалога, тема и sync (`v1.10.5`):** убран дублирующийся `<option value="">` в `buildFolderSelectOptions()`/`renderHeaderFolderBar()`, сведены `activePushPromise`/`activePullPromise` к единому `activeSyncPromise`, добавлены `--ais-pill-bg` / `--ais-pill-hover-bg` в светлую тему, убран лишний `syncPromptsFromDom()` в `renderSettingsView()`.
- **Накопительные фиксы (`v1.9.1`–`v1.10.4`):** Firefox `exportFunction` (`allowCrossOriginArguments: true`), безопасная запись `AIS_SYNC_PAYLOAD::` строго в `chunk[0]`, интеграция настроек в основное меню `⚙️ Settings` (`settings-menu` / `[data-test-id="user-settings-menu"]`), восстановление `setFolderColor()`, экранирование HTML, защита `resize`-слушателя и начальный статус точки Drive.

### Added
- **Накопительный функционал (`v1.9.0`–`v1.10.0`):** переключатель модальностей `Images / Video / Audio / Decisions` в `EXPLORE`, AI-каталогизация неотсортированных диалогов (экспорт промпта → валидация JSON с предпросмотром → применение) и быстрый пункт в меню `⚙️ Settings`.

### Changed
- **DRY/KISS-рефакторинг и производительность (`v1.10.5`):** вынесены общие константы/хелперы (`RPC_HOST`, `SYNC_PAYLOAD_PREFIX`, `DEFAULT_FOLDER_COLOR`, `isLibraryPage()`, `isSyncPromptTitle()`, `extractPromptId()`, `parseRpcJson()`, `_req()`, `upsertPromptListItems()`, `parseRpcMeta()`, `_walkSyncPayload()`, `_makeFolder()`, `_updateFolder()`, `switchTab()`, `_formatIndexStats()`, `_promptCreateFolder()`, `_promptRenameFolder()`, `_confirmDeleteFolder()`), пакетные транзакции IDB (`deleteFolders()`, `applyStructureSnapshot()`), `folderMap` в `/library`, дебаунс 120 мс в `MutationObserver` меню шестерёнки и упрощённый фильтр исключений в `build.ps1`.

### Removed
- Неиспользуемые `AISDriveSync.lastSyncMessage`, параметр `options.folderId` в `AISSearchEngine.search()`, дубль `filterOptions`/`searchThinking` и мёртвый код из `v1.10.4`.

## [aistudio-folders - 1.8.9] - 2026-10-11
### Fixed
- **Bypass CSP in Firefox & Chromium**: added `// @inject-into content` to run in isolated Content Script context, eliminating inline script CSP blocks (`script-src-elem`).
- **Iframe Isolation**: added `// @noframes` and `window.self !== window.top` guard to prevent hijacking by background Google iframes (`bscframe`).
- **Gecko safeExport**: added Firefox `safeExport` / `exportFunction` wrapper for non-conflicting network interception.
- **Failsafe UI Launch**: added multi-event (`DOMContentLoaded` + `load`) and 600ms fallback timer to guarantee UI initialization in SPAs.

## [aistudio-folders - 1.8.8] - 2026-10-05
### Fixed
- **Protobuf-Native Drive Sync**: fixed `CreatePrompt` / `UpdatePrompt` HTTP 400 error by preserving Google MakerSuite protobuf envelopes via `findAndReplaceSyncPayload()`.
- **Search Header Alignment**: aligned search bar strictly on the same baseline as the `History` title.
- **Micro-Dots & Compact Scope Filters**: reduced font size to 9px, dots to 4px.

## [Monorepo 2.0.0] - 2026-10-04
### Added
- Consolidated all standalone userscripts into a single monorepo structure:
  - `greasyfork-auto-publisher/`
  - `steamgifts/` (4 automation scripts & publishing tools)
  - `aistudio-folders/`
  - `wb-ozon-comparator/`
  - `steam-licenses/`
  - `steamdb-links/`
  - `huggingface-notes/`
  - `school-pocket-money/`
  - `lestrades-toolkit/`
- Implemented strict Deny-All Whitelist `.gitignore` standard (rev 8).
- Central index showcase in `README.md`.

## [GreasyFork Auto-Publisher Bridge - 1.1.0] - 2026-09-27
### Added
- Rich bilingual Markdown descriptions for all SteamGifts scripts (features, math formulas, links).
- Robust fallback selection for GreasyFork additional info textarea.
- Reliable Markdown radio button activation.
- Interactive control buttons in overlay: **`[Publish Now]`** and **`[Pause / Review]`**.
- Changelog autofill on script update pages.

---

## [GreasyFork Auto-Publisher Bridge - 1.0.0] - 2026-09-27
### Added
- Automated script code fetching from GitHub raw endpoints via `GM_xmlhttpRequest`.
- URL query triggers (`auto_publish`, `auto_update`, `auto_url`, `repo`, `user`).
- Dual editor support (native `textarea` & `CodeMirror` syntax highlighting).
- Floating UI overlay with status indicator and countdown timer.
