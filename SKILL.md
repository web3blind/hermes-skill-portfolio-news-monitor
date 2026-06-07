---
name: portfolio-news-monitor
description: Weekly X/Twitter digest по существенным активам портфеля. Использует
  curated watchlist, categories сигналов и короткий weekly summary без hourly flood.
version: 1.0.0
author: web3blind / Hermes Agent
license: MIT
metadata:
  hermes:
    tags:
    - portfolio-news-monitor
    - digest
    - portfolio
    related_skills: []
---
# portfolio-news-monitor

Weekly monitor для новостей и signal-упоминаний по активам портфеля.

## Что делать

1. Запусти:

```bash
node scripts/check-portfolio-news.js
```

Dry-run:

```bash
node scripts/check-portfolio-news.js --dry-run --pretty
```

2. Если `messages` пустой массив:
- ответь строго `NO_REPLY`

3. Если есть сообщения:
- верни только готовый digest как есть
- без длинных пояснений сверху

## Файлы

- `watchlist.json` — активы/проекты для weekly monitor
- `config.json` — lookback, лимиты, categories, watchlist accounts
- `state.json` — дедупликация по tweet id

## Принципы

- Мониторим только существенные активы портфеля
- Не ищем всё подряд — только curated signal categories
- Даём weekly digest, а не поток алертов
- Если watchlist пустой или не заполнен — молчим

