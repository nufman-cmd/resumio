# Оплата 99 ₽ через Prodamus: рабочая схема

Проверено 30.11.2026: тарифы — на `prodamus.ru/rates`, подпись — живым тестом на демо-форме
`demo.payform.ru` (форма открылась с товаром «Резюме PDF — 99 ₽»), вебхук — по официальной
документации `help.prodamus.ru`.

## Что важно знать сразу

**У Prodamus нет публичного REST-метода «создать платёж».** Интеграция строится на платёжной
странице: сервер собирает ссылку `https://<поддомен>.payform.ru/?...` с подписью, клиент платит
на ней, а факт оплаты приходит вебхуком. Хост `api.prodamus.ru` не отвечает (таймаут и с российского,
и с финского IP) — примеры из блогов с `POST /v1/payment` нерабочие, не тратьте на них время.

Платёжные страницы при этом живы: `demo.payform.ru` отдаёт 200 и корректно принимает подписанный
запрос.

## Тариф для самозанятого

| Параметр | «Старт для самозанятых» |
| --- | --- |
| Подключение | **0 ₽**, абонентской платы нет |
| Карты РФ, СБП, SberPay, T-Pay, Яндекс Пэй | **3,8%** с оплаты |
| Снижение по обороту | 3,5% от 500 тыс., 3,3% от 700 тыс., 3,1% от 1 млн, 2,9% от 4 млн ₽/мес — **по заявке в поддержку**, автоматически не применяется |
| Иностранные карты | 10%, минимум 100 ₽ |
| Чеки | автоматически клиенту + выгрузка в «Мой налог» |
| Что входит | платёжные ссылки, виджет, 8 способов оплаты, отчёты |
| Чего нет | рекуррентных платежей (они в полном тарифе за 10 000 ₽) |
| Свой сайт | **не обязателен**, можно работать по ссылке |

Для разового платежа 99 ₽ подписки не нужны — «Старт» подходит. Комиссия с 99 ₽ — 3,76 ₽,
на счёт приходит 95,24 ₽; налог НПД 4% (3,81 ₽) платится отдельно.

## Схема потока

```
Клиент            Наш сервер                    Prodamus
  |                   |                             |
  |— «Оплатить» —————>|                             |
  |                   | собирает параметры + HMAC   |
  |                   |— GET payform.ru/?... ——————>|
  |<— 302 на payform —|                             |
  |———————————— платит картой / СБП ——————————————>|
  |                   |<— POST вебхук (Sign) ———————|
  |                   | проверяет подпись, ставит    |
  |                   | заказ paid, выдаёт токен     |
  |                   |———— 200 OK ————————————————>|
  |<— urlSuccess: /success?token=... —————————————|
```

Правила, которые нельзя нарушать:
- переход на `urlSuccess` **не подтверждает оплату** — только вебхук с валидной подписью;
- на вебхук нужно ответить `200`, иначе Prodamus повторяет отправку;
- проверять подпись обязательно, иначе оплату можно подделать обычным POST-запросом.

## 1. Создание платёжной ссылки

Параметры (обязательные: `do`, `products`, `sys`; `sys` — код интеграции, его выдаёт поддержка):

| Параметр | Значение |
| --- | --- |
| `do` | `link` — вернуть короткую ссылку, `pay` — сразу страница оплаты |
| `products[0][name]` | «Резюме PDF» |
| `products[0][price]` | `99` — **в рублях**, не в копейках |
| `products[0][quantity]` | `1` |
| `order_id` | ваш номер заказа, например `resumio-20261130-0001` |
| `urlSuccess` | куда вернуть клиента после оплаты |
| `urlNotification` | ваш HTTPS-адрес для вебхука |
| `type` | `json` — ответ в JSON |
| `callbackType` | `json` — вебхук в JSON |
| `customer_email` | нужен для чека |
| `signature` | HMAC-SHA256, см. ниже |

### Подпись — проверенный рецепт

Алгоритм из документации: привести значения к строкам, отсортировать ключи **вглубь**,
сериализовать в JSON, экранировать `/` как `\/`, подписать SHA-256 секретным ключом.

Ключевой момент, на котором легко ошибиться: **подписывается вложенная структура** (`products`
как массив объектов), а в URL уходят плоские PHP-ключи `products[0][name]`. Если подписать
плоские ключи, Prodamus ответит «Ошибка подписи передаваемых данных. Оплата отменена» —
именно это и произошло в первом тесте.

```python
import json, hmac, hashlib, urllib.parse

def _sort_deep(value):
    if isinstance(value, dict):
        return {k: _sort_deep(value[k]) for k in sorted(value)}
    if isinstance(value, list):
        return [_sort_deep(v) for v in value]
    return str(value)

def signature(payload: dict, secret: str) -> str:
    body = json.dumps(_sort_deep(payload), ensure_ascii=False, separators=(",", ":"))
    body = body.replace("/", "\\/")
    return hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest()

core = {
    "do": "pay",
    "order_id": "resumio-20261130-0001",
    "customer_email": "client@example.com",
    "urlSuccess": "https://resumio.ru/success",
    "urlNotification": "https://resumio.ru/api/prodamus/webhook",
    "sys": "resumio",                      # код интеграции от поддержки
    "products": [{"name": "Резюме PDF", "price": "99", "quantity": "1"}],
}
core["signature"] = signature(core, SECRET)

flat = {
    "do": "pay",
    "order_id": core["order_id"],
    "customer_email": core["customer_email"],
    "urlSuccess": core["urlSuccess"],
    "urlNotification": core["urlNotification"],
    "sys": core["sys"],
    "type": "json",
    "callbackType": "json",
    "products[0][name]": "Резюме PDF",
    "products[0][price]": "99",
    "products[0][quantity]": "1",
    "signature": core["signature"],
}
pay_url = "https://resumio.payform.ru/?" + urllib.parse.urlencode(flat)
```

Проверить на демо можно бесплатно: поддомен `demo`, секретный ключ демо-формы
`2y2aw4oknnke80bp1a8fniwuuq7tdkwmmuq7vwi4nzbr8z1182ftbn6p8mhw3bhz` (опубликован в документации).
На демо-платежах подпись намеренно отличается — боевой ключ демо-платежи не примет.

### curl

```bash
curl -G 'https://resumio.payform.ru/' \
  --data-urlencode 'do=pay' \
  --data-urlencode 'order_id=resumio-20261130-0001' \
  --data-urlencode 'products[0][name]=Резюме PDF' \
  --data-urlencode 'products[0][price]=99' \
  --data-urlencode 'products[0][quantity]=1' \
  --data-urlencode 'customer_email=client@example.com' \
  --data-urlencode 'urlSuccess=https://resumio.ru/success' \
  --data-urlencode 'urlNotification=https://resumio.ru/api/prodamus/webhook' \
  --data-urlencode 'sys=resumio' \
  --data-urlencode 'type=json' \
  --data-urlencode 'callbackType=json' \
  --data-urlencode "signature=$SIGNATURE"
```

## 2. Вебхук

Приходит `POST` в формате `multipart/form-data`. Подпись — в заголовке `Sign` (hex, 64 символа).
Проверять нужно по полю `submit` из тела, а не по отдельным полям.

Поля тела:

| Поле | Смысл |
| --- | --- |
| `order_id` | номер заказа **в системе Prodamus** |
| `order_num` | ваш номер (`order_id`, который отправляли) |
| `sum` | сумма заказа |
| `payment_status` | `success` / `order_canceled` / `order_denied` |
| `payment_type` | способ оплаты текстом |
| `commission`, `commission_sum` | комиссия |
| `attempt` | номер попытки доставки |
| `products` | массив позиций |
| `submit` | данные, по которым считается подпись |

```python
import email, json, hmac, hashlib

def parse_multipart(body: bytes, content_type: str) -> dict:
    msg = email.message_from_bytes(
        b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + body
    )
    out = {}
    for part in msg.get_payload():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        if name.startswith("products"):
            continue                       # вложенные позиции разбираем при необходимости
        out[name] = payload.decode("utf-8", "ignore")
    return out

def verify(body: bytes, content_type: str, sign_header: str, secret: str) -> bool:
    fields = parse_multipart(body, content_type)
    raw = fields.get("submit")
    if not raw:
        return False
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return False
    expected = signature(data, secret)     # та же функция, что при создании ссылки
    return hmac.compare_digest(expected, sign_header or "")
```

Код парсера и проверки прогнан локально: валидная подпись → `True`, чужая подпись → `False`,
подмена тела запроса → `False`.

В `send_json`-подобном ответе вернуть ровно `200` и короткое тело (`success`). При 4xx/5xx
Prodamus повторяет отправку — это ещё один повод не отвечать ошибкой на уже обработанный заказ:
сначала проверьте, не помечен ли заказ оплаченным, потом отвечайте 200.

## 3. Статус платежа

Отдельного публичного метода «дай статус заказа» у Prodamus нет. Источник истины — вебхук
и личный кабинет. REST-методы, которые есть: `setActivity`, `setSubscriptionDiscount`,
`setSubscriptionPaymentDate` (управление подписками, `https://<домен>/rest/<метод>/`).
Поэтому заказ должен храниться у вас: `order_id`, сумма, статус, `attempt`, время вебхука.

## 4. СБП и QR

Платёжная страница Prodamus сама показывает кнопку СБП и QR-код — рисовать ничего не нужно,
клиент сканирует с экрана. Отдельного API «отдай картинку QR» в документации нет. Если нужен
QR на своём экране, придётся генерировать его из строки СБП самому — но это уже вне Prodamus
и требует согласования с поддержкой.

## 5. Чеки

На тарифе «Старт» чеки формируются автоматически и выгружаются в «Мой налог» — но **выгрузку
нужно включить**: сама она не появляется. В кабинете связать аккаунт НПД и проверить первый
тестовый платёж до запуска.

## 6. Возвраты и лимиты

- Возврат — из кабинета Prodamus; чек НПД по возврату нужно аннулировать (в «Мой налог»).
- Лимит НПД — 2,4 млн ₽ в год. При среднем чеке 99 ₽ это ~24 000 продаж; при приближении
  к порогу переходить на ИП (УСН 6%).
- Вывод средств — по договору с Prodamus на счёт самозанятого; реквизиты указываются при подключении.

## Сравнение с альтернативами

| | Prodamus «Старт» | Робокасса (Робочеки СМЗ) | ЮKassa |
| --- | --- | --- | --- |
| Подключение | 0 ₽ | 0 ₽, от 1 рабочего дня | онлайн, паспорт + ИНН |
| Карты РФ | 3,8% | 3,9% (3,4% от 100 тыс./мес) | ~4,27% с НДС |
| СБП | 3,8% | 3,5% (3,0% от 100 тыс./мес) | ~3,5% на T-Pay/ЮMoney |
| Чеки НПД | автоматически + «Мой налог» | автоматически, «Робочеки СМЗ» бесплатно | **с 29.12.2025 не поддерживаются** — вручную |
| API | платёжная ссылка + вебхук | полноценный API + вебхуки | полноценный API + вебхуки |
| Кому | быстрый старт без сайта | чуть дешевле СБП, зрелый API | если клиенты платят через ЮMoney/T-Pay |

Для продукта за 99 ₽ разница между 3,8% и 3,5% — 30 копеек с продажи. Решающий фактор —
чеки: у Prodamus и Робокассы они автоматические, у ЮKassa для самозанятых — руками.

## Чек-лист подключения

- [ ] Статус самозанятого активен, приложение «Мой налог» настроено.
- [ ] Заявка на «Старт для самозанятых» (0 ₽), получены: поддомен `*.payform.ru`, секретный ключ, код `sys`.
- [ ] В кабинете включена выгрузка чеков в «Мой налог».
- [ ] `urlNotification` указывает на HTTPS-адрес (не http, не localhost).
- [ ] Подпись проверена на демо-форме: форма показывает товар и сумму, без «Ошибки подписи».
- [ ] Вебхук проверяет `Sign` по полю `submit`, отвечает 200, идемпотентен по `order_num`.
- [ ] Тестовая оплата 1 ₽ прошла: заказ помечен paid, чек виден в «Мой налог».
- [ ] Возврат протестирован, чек аннулирован.
- [ ] Секретный ключ хранится в переменной окружения, не в репозитории.
