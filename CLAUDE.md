# ai-ready-pw-trace

CLI: Playwright `trace.zip` → компактный Markdown/JSON для LLM-агента. Описание и запуск — `README.md`.

## Команды

- `npm test` — `node:test`; `test/real-traces.test.ts` работает на локальной `traces/*.zip` и пропускается без неё.
- `npm run typecheck` — `tsc --noEmit`.
- `npm run digest -- traces/` — сгенерировать отчёты в `trace-digests/` из исходников.
- `npm run build` — JavaScript в `dist/` (`tsconfig.build.json`: импорты `./x.ts` переписываются в `./x.js`). В npm уходит только `dist/`: Node не запускает `.ts` из `node_modules`.
- Публикация: поднять `version` в `package.json` → `npm publish` (`prepublishOnly` сам прогонит typecheck, тесты и сборку). Перед публикацией проверь пакет: `npm pack`, установка tgz в пустую папку, `npx ai-ready-pw-trace` на Node 20 (`npx -y node@20 …`) — минимальная версия из `engines`.

## Правила

- Вывод должен быть детерминированным: никаких `Date.now()` и случайностей, у всех сортировок есть вторичный ключ. Строки сравнивай через `cmp` из `src/digest.ts`, а не `localeCompare`: порядок `localeCompare` зависит от локали машины. Проверяется тестами.
- В вывод не попадают бинарные данные, DOM, заголовки и тела запросов. Новые поля добавляй с лимитом в `LIMITS` (`src/digest.ts`) и счётчиком отброшенного в `omitted`.
- Любой текст из трейса, который попадает в вывод (действия, ошибки, консоль), проходит маскирование: `maskParams` для параметров URL, `maskAction` для значений `Fill` в поля секретов.
- `traces/` и `trace-digests/` — данные реального проекта, в git не попадают (`.gitignore`). Перед коммитом проверяй, что в тестах и документации нет имён, адресов и путей из реальных трейсов: репозиторий публичный.
- Бюджет `--budget-kb` ограничивает только нашу часть отчёта: `error-context.md` в реальных прогонах занимает до 25 КБ (весь spec в `# Test source`) и не должен вытеснять факты.
- В разработке Node запускает `.ts` напрямую (type stripping): только стираемый синтаксис (без `enum`, `namespace`, parameter properties), импорты с расширением `.ts`. Собранный пакет должен работать на Node ≥ 20: не используй API новее (`engines` в `package.json`).
- TypeScript закреплён на 6.x: внешние инструменты проверки используют JS API компилятора (`ts.sys`, `readConfigFile`), которого нет в нативном TypeScript 7.

## Формат trace v9 (Playwright 1.63) — грабли

- `test.trace` — шаги раннера: `before`/`after` по `callId`, `parentId` строит дерево, `method` ∈ `pw:api | expect | test.step | hook | fixture | test.attach`. Локатор действия лежит в `subtitle`, а не в `title`.
- Финальные ошибки — события `type: "error"` в `test.trace` (при soft-assert их несколько). `after.error` есть и у пойманных ошибок, и у родительских шагов с тем же текстом.
- Таймаут теста: первое событие `error` — `Test timeout of Nms exceeded.` без стека и без шага с тем же текстом; второе — прерванное действие (`locator.click: Test timeout…`), оно завершается позже. Момент таймаута — начало верхнеуровневого хука `After Hooks`: раннер сразу запускает очистку, и её действия не должны попасть в «последние действия».
- В стеках встречаются псевдо-пути (`project#chromium`): при вычислении корня проекта учитываются только абсолютные пути.
- `N-trace.trace` — события браузерного контекста. Самые тяжёлые строки (`frame-snapshot`, `screencast-frame`, `log`, `input`) отбрасываются по префиксу строки без `JSON.parse`.
- `N-trace.network` — записи `resource-snapshot` в формате HAR плюс `_monotonicTime` и `_resourceType`; status `-1` — запрос без ответа.
- Монотонное время в `test.trace`, `N-trace.trace` и сети на одной шкале; ноль — `monotonicTime` из `context-options` раннера.
- `src/<sha1(абсолютный путь)>.<ext>` — исходники из стека.
- В HTML-отчёте трейсы лежат в `html-report/data/<sha1>.zip` рядом с `.md` (копии error-context) и `.png`; `html-report/trace/` — сам Trace Viewer, трейсов в нём нет. Трейс от постороннего zip отличаем по оглавлению архива: есть `test.trace` или `N-trace.trace`.
- Вложение `error-context` (text/markdown) выводим целиком, не разбирая. Внутри: ARIA-снапшот — в секции `# Page snapshot` (одна ошибка, не `expect`) или отдельным ```` ```yaml ```` блоком после каждой ошибки в `# Error details`; в `# Test source` — весь файл верхнего кадра стека (в реальных прогонах до 14 КБ).
