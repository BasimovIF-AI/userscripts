# AGENTS.md — Operational Manual: userscript-aistudio-folders

## 1. Миссия, KPI и границы проекта (Mission & Scope)

- **Миссия:** Автономный Tampermonkey-юзерскрипт (`aistudio-search-folders.user.js`) для веб-интерфейса Google AI Studio (`https://aistudio.google.com/*`), добавляющий полнотекстовый поиск по всем сообщениям (включая скрытые блоки размышлений `Thought`), древовидные иерархические папки для диалогов и нативную автосинхронизацию структуры папок через внутренний RPC Google Диска (MakerSuite Service).
- **Ключевые KPI:**
  - 100% полнота локального поискового индекса по всем диалогам пользователя.
  - Zero-Latency UI: рендеринг дерева папок и фильтрации мгновенно из IndexedDB без ожидания сетевых ответов.
  - Автоматическая синхронизация структуры через скрытый системный файл `[AI Studio Enhancer Sync]` на Google Диске пользователя без внешних сторонних серверов.
  - Бесшовное перехватывание токенов авторизации через `window.fetch` при загрузке страницы (`@run-at document-start`).
- **Границы и ограничения (Scope / Non-Goals):**
  - **In-Scope:** Индексация сообщений диалогов, дерево папок (drag-and-drop, вложенность), нативный RPC Google (`MakerSuiteService`), IndexedDB, перехват сетевых заголовков.
  - **Non-Goals:** Отправка запросов к сторонним API, генерация ответов вместо моделей Gemini.

---

## 2. Сборка и верификация (Build & Verification)

- **Команда сборки и валидации:**
  ```powershell
  pwsh -NoProfile -File build.ps1
  ```
- **Синтаксическая проверка скрипта:**
  ```powershell
  node -c aistudio-search-folders.user.js
  ```

---

## 3. Архитектурные правила и инварианты

1. **Единый самодостаточный юзерскрипт (`aistudio-search-folders.user.js`):**
   Работает без внешних библиотек при `@run-at document-start` для гарантированного перехвата сетевых заголовков авторизации Google AI Studio.
2. **Слой хранения IndexedDB (`AISDatabase`):**
   - База: `AIStudioEnhancedDB` (версия 1).
   - Общая обёртка транзакций `_withTx(storeNames, mode, executor)`, хелпер `_req(request, fallback)`, `getUserPrompts()` (автоматически исключает служебный `[AI Studio Enhancer Sync]`) и пакетные транзакции `deleteFolders(folderIds)` / `applyStructureSnapshot(folders, promptFolders, promptMetas)`.
   - Таблица `prompts`: метаданные и тело диалогов, привязка `folderId`.
   - Таблица `folders`: иерархия папок с поддержкой `parentId` (древовидная структура).
3. **Облачная синхронизация через Google Диск (`AISDriveSync`):**
   - Использует эндпоинт `MakerSuiteService` (`$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService`).
   - Сохраняет структуру папок и привязки внутри служебного файла `[AI Studio Enhancer Sync]`.
   - Кэширует заголовки авторизации (`authorization`, `x-goog-api-key`, `x-goog-authuser`) в `localStorage`.
4. **Безопасность сетевого слоя (`AISApiClient`):**
   - Перехват `fetch` через `unsafeWindow.fetch` или `window.fetch`.
   - Клонирование тела запроса RPC для формирования валидных envelope-запросов к Google API.

---

## 4. Подводные камни и нетривиальные решения

1. **Перехват заголовков Google RPC:**
   Google AI Studio использует внутренний протокол RPC с динамическими токенами. Скрипт перехватывает первый валидный исходящий запрос к `MakerSuiteService` и кэширует заголовки для фонового опроса.
2. **Дедупликация и защита от Race Conditions в облачном Sync:**
   Для исключения параллельных конфликтующих операций методы `pushToDrive` и `pullFromDrive` используют единый shared-промис (`activeSyncPromise`) и дебаунс в 5 секунд.
3. **Изоляция стилей в Angular / Material Web Components:**
   AI Studio использует Web Components и Angular. Дерево папок инжектируется в левый сайдбар с префиксами `.ais-*` и динамическим расчетом высоты для предотвращения сдвигов интерфейса.
4. **Интеграция в левый Angular-сайдбар (`ms-nav-items-main-v2`, `v4-nav`) и нативную шестерёнку (`⚙️ Settings`):**
   Дерево папок монтируется строго под элементом `History` (`a[href="/library"]`) внутри `ms-nav-items-playground-v2` (с исключением `Playground` и прочих ссылок `/prompts/new_chat`). Разделы `BUILD` и `MANAGE` скрываются через `applyBuildManageVisibility`, а дополнительные разделы модальностей `Images`, `Video`, `Audio`, `Decisions` внутри `ms-playground-modality-nav` скрываются через `applyExploreModalitiesVisibility` (по умолчанию выключены, `Playground` и `History` всегда видны). Высота дерева (`adjustTreeElasticHeight`) ограничивается минимальной верхней границей среди видимых нижних блоков (`div.bottom-actions`, `ms-navbar-footer`, `ms-account-switcher`). Настройки расширения встроены непосредственно в основное нативное меню шестерёнки (`mat-mdc-menu-panel.settings-menu` / `[data-test-id="user-settings-menu"]`) с отсевом вложенных подменю (`products and apps` / `google antigravity`), через `MutationObserver({ childList: true, subtree: true, characterData: true })` с дебаунсом 120 мс и резервный вызов `this._scanSettingsMenus()` на каждом тике `observeNavigation()`. Управление папками переведено на контекстное меню (ПКМ) и клавишу F2.
5. **Адаптивность к светлой и темной темам без ложного срабатывания:**
   Удалены прямые привязки к системному медиа-запросу `@media (prefers-color-scheme: dark)`, вызывавшему почернение окна настроек при тёмной теме Windows и светлом оформлении сайта. Динамический `detectAiStudioTheme()` замеряет классы `light-theme`/`dark-theme` и вычисленный цвет фона ключевых контейнеров (`ms-library`, `ms-library-page`, `main`, `.mat-drawer-content`) и синхронизирует классы темы на `body` и `#ais-modal-backdrop` как через `MutationObserver`, так и при каждом открытии модального окна (`openModal()`).
6. **Нативный монохромный дизайн, выровненный поиск и компактные фильтры:**
   Интерфейс скрипта строго следует монохромному дизайну Google AI Studio (полный отказ от синих акцентов `#1a73e8`, нейтральные границы `#dadce0`/`#3c4043`). В тулбаре `div.header-container` блок `.header-actions` прижимается вправо (`margin-left: auto`), чтобы группа `All | My files | Shared | Drive | • | Search` оставалась плотной и выровненной по одной линии с заголовком `History`. Контейнер `.ais-search-wrapper` имеет `position: relative` (без `margin-left: auto`), а блок фильтров `.ais-scope-dots-row` спозиционирован абсолютно (`top: calc(100% + 3px); right: 0;`). Фильтры выполнены в стиле Notion / Linear со сверхкомпактным шрифтом `9px`, микро-точками `4px` и зазором `gap: 3.5px`. В полосе над таблицей (`.ais-lib-top-bar`) размещаются хлебные крошки папок слева и бейдж `Найдено: N ✕` справа (без конфликта с `.search-bar-close-button`). Активная вкладка в окне настроек оформлена как мягкий нейтральный чип Google Chip (`#e8eaed`). Статусный индикатор синхронизации (`.ais-cloud-drive-dot`) монтируется непосредственно перед `#ais-search-wrapper`. Для 800+ диалогов в `AISDatabase` ведётся счётчик `changeVersion`, а `applyLibraryFilter()` пропускает холостые тики `setInterval(800ms)` по ключу `filterKey`.
7. **Безотказная Protobuf-Native синхронизация (Google Drive Sync):**
   Для исключения ошибок десериализации Google MakerSuite `HTTP 400` (`Unexpected list for single non-message field` и `Invalid value at 'prompt.chunked_prompt.chunks[0].create_time.seconds'`) скрипт не конструирует синтетические массивы реплик и не сканирует вложенные массивы чанков (так как `chunk[32]` — это `google.protobuf.Timestamp create_time`). Метод `AISParser.findAndReplaceSyncPayload()` подменяет только существующий маркер `AIS_SYNC_PAYLOAD::...` либо строковое текстовое поле `chunk[0]` (`typeof c[0] === 'string'`), а при отсутствии подходящего слота возвращает `false` (ошибка перехватывается до отправки `CreatePrompt`/`UpdatePrompt`). В карточке настроек статус отображается в нативном бейдже Google Status Pill (`.ais-sync-badge` с микро-точкой 7px и временем последней синхронизации).
8. **Изоляция окружения, обход CSP и кроссбраузерность (Firefox & Chromium):**
   Скрипт использует мета-теги `@noframes`, `@sandbox JavaScript` (Tampermonkey `USERSCRIPT_WORLD`) и `@inject-into content` (Violentmonkey), что исключает блокировку скрипта строгой политикой `Content-Security-Policy: require-trusted-types-for 'script'` и `script-src` с `nonce`. Программный барьер `window.self !== window.top` предотвращает ошибочное выполнение во вспомогательных скрытых фреймах Google (`bscframe`). Для Firefox Gecko перехватчики `fetch` и `XMLHttpRequest` и их колбэки экспортируются через `exportFunction(fn, win, { allowCrossOriginArguments: true })`, сырой объект `arguments` не используется (только `...args` и скалярные вызовы `.call(...)`), `myFetch` остаётся обычной (не `async`) функцией и возвращает нативный `Promise` страницы, заголовки нормализуются с учётом `win.Headers`/`win.Array`, а метаданные XHR хранятся в `WeakMap` вместо expando-свойств. В `init()` действует тройной механизм запуска (DOMContentLoaded, load, setTimeout failsafe) с независимым `try...catch` на каждом этапе инициализации UI.
9. **AI-каталогизация без внешних API (Prompt Export → JSON Import):**
   Методы `AISFolderManager.buildCatalogPrompt()`, `parseCatalogResponse()` и `applyCatalogPlan()` реализуют офлайн-полуавтоматическую каталогизацию неотсортированных диалогов (включая осиротевшие `folderId`). Валидатор снимает Markdown-ограждения, проверяет существование `promptId`/`folderId`, дедуплицирует новые папки, топологически сортирует `tempId`-цепочки с защитой от циклов `parentId` и по умолчанию не перезаписывает уже распределённые диалоги. Применение всегда проходит через шаг предпросмотра и завершается единственным `driveSync.triggerAutoSync()`.
10. **Регламент релизов и синхронизации с монорепозиторием GitHub (`BasimovIF-AI/userscripts`):**
   При выпуске любого релиза (SemVer `vMAJOR.MINOR.PATCH`) агент ОБЯЗАН:
   1. Выполнить синтаксическую валидацию `node -c aistudio-search-folders.user.js` и сборку `build.ps1`.
   2. Закоммитить изменения в локальном репозитории `userscript-aistudio-folders`.
   3. Скопировать актуальные файлы проекта (`aistudio-search-folders.user.js`, `CHANGELOG.md`, `README.md`, `AGENTS.md`, `build.ps1`) в монорепозиторий `E:\Ильгиз\Documents\VibeCoding\TM_Scripts\userscript-hub\aistudio-folders\`.
   4. Зафиксировать обновление в `userscript-hub/CHANGELOG.md`.
   5. Закоммитить и выполнить обязательный `git push origin main` в приватный репозиторий `https://github.com/BasimovIF-AI/userscripts.git`.
