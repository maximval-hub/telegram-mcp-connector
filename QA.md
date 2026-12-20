# Проверка Personal Assistant 0.1.0

## Исправление проверки результата

Проверено в production 27.10.2026: commit `4b771359c56dac3cb348fe315ff6caeb546f91f7`, Render deploy `dep-dbft00ifngtc73f8ojg0` Live. Все 66 тестов, TypeScript, production smoke и прежние UI-потоки прошли. Авторизованный verify уже существующей записи вернул HTTP200: unknown → sent, reason=null; последующий GET подтвердил сохранение того же messageId, адресата и текста. Endpoint отправки в этой проверке не вызывался. В outbox было и осталось 4 записи, audit вырос с 12 до 13. Схема не менялась.

Диагностика старого сообщения только GET: HTTP200, совпадают exact message ID, chat ID, account ID, is_sender=1, sender ID и точный текст. Старый код скрывал причину единственной неудачной проверки сразу после отправки; точную первоначальную сетевую причину установить нельзя. Повторное чтение сейчас проходит.

Новые моки: временные 404/5xx/network перед успешным GET, исчерпание четырёх попыток, запрет повторов POST, несовпадение всех полей, 401/403/429 без смены ключей, отдельный verify без отправки, отсутствие авторизации, инъекция нового текста, pending/cancelled/sending/missing ID, повтор и конкуренция. Схема базы не меняется. Live-проверка допускает только чтение ранее отправленного сообщения и обновление его локального подтверждения.

## Изменение: прямой dispatch из Computer

Сохранены ручная панель и все предыдущие пути. Добавлены проверки opt-in/default-off, анонимного запрета и отсутствия админских прав у ключа, точного адресата/текста/digest, обязательной явной команды, global kill-switch, SELF_ONLY, смены отправителя, общего дневного лимита, конкуренции, повторного использования userRequestId с другим черновиком и terminal/unknown/failed без повторов. Отдельно проверяется сохранение результата и запретов после перезапуска. Реальные сообщения для проверки не отправлять.

## Обновление 27 октября 2026: Unipile sending

48 тестов, TypeScript, production build/smoke пройдены. Добавлены проверки точного получателя/текста, отдельных API-ключей, принадлежности чата, отказа каналам и неизвестным чатам, изменения адресата и отправителя во время preflight, единственного POST, неопределённого результата и 90-дневного удаления содержимого с сохранением идемпотентности.

Playwright: группа, личный адресат, «Избранное» в симуляции; обязательное подтверждение, точный многострочный текст без HTML-интерпретации, отмена, все вкладки, вход/выход, unknown без возможности повтора. На 375px и desktop нет горизонтального переполнения; ошибок JavaScript нет. В рабочем режиме адресат по умолчанию пустой: до выбора черновик не создаётся; недоступное «Избранное» не предлагается.

На Render подтверждены Unipile ready, отправка включена, сохранность архива и монитор RUNNING. Проверка реального черновика: создание201, review от ассистента403, review владельца200, точное совпадение адресата/текста, затем отмена. Ни одного реального сообщения не отправлено. HTTP401 для анонимного чтения списка адресатов. Это проверка подключения и защиты, не сквозной тест доставки сообщения.

Ниже сохранена история первоначальных проверок.

Дата: 25 октября 2026. Проверка в облачной среде разработки, не на сервере Render.

## Объём проверки

Передача сообщений Telegram в тестах заменена контролируемой имитацией. Никакие настоящие аккаунты не авторизованы; ни одно сообщение не отправлено. Это проверка программы и защитных механизмов, не сквозная проверка Telegram.

## Автоматические тесты

`npm run check`: проверка TypeScript пройдена.

`npm test`: **20 тестов пройдено, 0 ошибок**:

1. Анонимному запросу закрыты черновики; healthcheck не содержит личных данных.
2. Неверный ключ и чужой Origin не допускают вход.
3. Ключ ассистента не может авторизовать Telegram, подтверждать, отменять или отправлять.
4. Проверенный текст отправляется однократно через имитатор; успех устанавливается по результату транспорта.
5. Поддельное подтверждение и изменённый хеш запрещены.
6. Подтверждение привязано к конкретной административной сессии.
7. Истёкший черновик не отправляется.
8. Отменённый черновик не отправляется.
9. Общий выключатель отправки соблюдается.
10. Режим «только Избранное» соблюдается.
11. Смена аккаунта-отправителя запрещает старую отправку.
12. Повтор создания с тем же ключом не дублирует черновик; изменённый запрос конфликтует.
13. Текст не хранится открыто в SQLite; неверный ключ отклонён.
14. Неизвестный результат не повторяется автоматически.
15. Явный отказ транспорта не помечается успехом.
16. Перезапуск аннулирует pending и переводит незавершённые sending в unknown.
17. Пустой, слишком длинный текст и дополнительные поля отклонены.
18. Выход аннулирует сессию.
19. Подтверждение чужого черновика отклонено.
20. Генерируемый base64-ключ работает; подмена ID шифрованной записи отклонена.

`npm run build`: собраны клиент и сервер. `node script/smoke.cjs`: производственная сборка запускается с временными случайными ключами; проверены healthcheck с записью в SQLite, CSP, вход, состояние «Telegram не настроен», выключенная отправка и отсутствие ключа в журнале.

Нативная библиотека действительно загружена локально через `tdl.execute(getOption(version))`: результат **1.8.69**. Это не доказательство работоспособности реального входа или отправки.

`npm audit`: в текущем дереве зависимостей известных уязвимостей не обнаружено. Для устранения найденных проблем обновлены разрешённые зависимости и установлен override `postcss-selector-parser@7.1.6`; после этого повторно прошли сборка и проверки. Такой аудит не равнозначен независимому аудиту безопасности.

## Интерфейс

Проверка Playwright выполнена на 1400×950 и 375×812:

- Вход в изолированную демонстрацию.
- Создание черновика, точное сохранение переносов строк и строк, похожих на HTML.
- Отправка недоступна до отметки подтверждения.
- Симуляция отправки с явной надписью «В Telegram ничего не отправлено».
- Отмена, закрытие проверки, просмотр статусов.
- Переключение вкладок «Исходящие» / «Подключение».
- Обновление статуса, выход и повторный вход.
- Отказ при выборе другого получателя в self-only демонстрации.
- Длинный непрерывный текст в мобильном диалоге; перенос без горизонтального переполнения.
- Возврат с мобильной ширины на настольную.

Ошибок JavaScript при проверенных действиях не обнаружено. Страницы и текст в модальном окне не имеют горизонтального переполнения; длинный текст прокручивается внутри области просмотра.

## Не проверено и обязательно до рабочего запуска

- Первоначальная Docker-сборка и запуск контейнера в Render успешно выполнены 25.10.2026; healthz подтвердил запись в SQLite на подключённом диске. Отдельная проверка конкурирующих процессов и блокировки `flock` в этом окружении не выполнялась.
- Реальная авторизация конкретного аккаунта: телефон, код, 2FA, возможные дополнительные ограничения.
- Фактическая отправка и подтверждение на серверах Telegram, включая обработку отказа, тайм-аута и платных сообщений.
- Повторный вход после перезапуска Render на реальной сессии.
- Проверка восстановления из резервной копии и сверка исходящих после сбоя.
- Подключение Computer к этому API через защищённые реквизиты.
- Независимый аудит безопасности, нагрузочное тестирование и наблюдение за доступностью.

**Вывод:** пакет подготовлен к контролируемому развёртыванию и приёмочным испытаниям. Это ещё не работающая производственная интеграция.

Панель уже работает в Render; это не означает, что личный Telegram подключён. После изменения названия на Personal Assistant повторно пройдены 20 тестов, сборка, production smoke и основные действия демоверсии; регистрация Telegram-приложения остановлена серверным ограничением «Too many attempts».
# Read-only Unipile monitoring, 26 October 2026

## Personal/group archive verification, 26 October 2026

39/39 automated tests pass after the archive addition, with TypeScript, production build and smoke. Added tests cover encrypted persistence, time bounds, deduplication, transaction rollback, privacy-safe attachment metadata, 90-day purge, cursor pagination/reopen, missing database fail-closed, account/type filtering and Retry-After. All archive routes return401 anonymously.

Browser QA: existing demo login/logout, draft/review/confirmation/simulated-send/cancel/wrong-recipient, connection, monitor and refresh pass. New Archive view tested empty, synthetic populated, chat selector, pagination and SYNCING/WAITING_PROVIDER_HISTORY/ERROR/NOT_CONFIGURED states. 375px and desktop have no overflow; no JavaScript errors. Tests use fixtures, not live message text. Fresh production browser confirms new bundle, archive401, health OK and mobile login without errors.

Production verification completed after deployment `dep-dbfpvs6c6qcc73ehno00` (commit fe27a58). Real provider response HTTP200/RUNNING at 21:47:27 MSK and a scheduled repeat at 22:02:28 MSK. Authenticated monitor GET returned readOnly=true, autoRestart=false, stale=false, pollSeconds=60; runtime SENDING_ENABLED=false and SELF_ONLY=true. Production token restricted to Accounts Read only, expires 2026-11-25. Fresh browser verified served monitor bundle, health OK, anonymous monitor401 and mobile login with no JS errors/overflow. No live Telegram messages or account restarts.

TypeScript, 29 tests, production build and smoke passed. All existing demo flows rerun in Playwright: login/logout, exact-text draft review, disabled send before checkbox, simulated send, cancellation, wrong recipient error, connection and refresh tabs. New monitor tab tested at desktop and 375px without overflow or new JavaScript errors.

Production client tested with mocked API status states: RUNNING, STOPPED, CREDENTIALS, CHECK_FAILED, STALE, NOT_CONFIGURED and unauthorized response. These fixture tests are separate from the real production checks above. No Telegram messages sent, no restarts and no paid subscription actions.
