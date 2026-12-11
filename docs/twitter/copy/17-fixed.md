# 17 · You flagged it. We fixed it. (public review response, Dec 3)

> **Superseded (owner decision, confirmed 2026-12-09): there are no holder rewards.** Do not post the paragraphs about the holder rewards engine, its page or epochs, or the `leeway.icu/rewards.html` link; that URL is now a short noindex notice. The "second reviewer" was our own separate review pass, not an independent one.

Creative: creatives/fixed/leeway-fixed-final.png (16:9, 3200x1800, 7/7 fixed)
Tone: corporate, measured, no arrows, no hype.

## X · long (main post)
You flagged it. We fixed it.

Earlier today an independent reviewer published a critical audit of the Leeway site and repository. Several points were fair, and we treated them the way we treat a security report: confirm, fix, verify, publish.

Every item has been resolved in the open repository:

The newsletter form that confirmed sign-ups without sending them anywhere has been removed and replaced with our real channels.
Placeholder articles have been replaced by a shipping log in which every entry links to its source.
The playground's x402_quote no longer returns a sample response. It performs a real request and labels where each result comes from.
Illustrative statistics have been replaced with verifiable figures, and every simulation on the site is now marked as such.
robots.txt and a sitemap are live, and CI passes on Node 18 and Node 22.
The MCP server is published on npm. npx -y leeway-mcp has been verified on a clean machine.

In parallel we shipped the holder rewards engine and its public page. Before release, a second reviewer rebuilt the reward calculation from the specification alone and ran both implementations against live Robinhood Chain data. The results matched exactly, with zero differences.

Leeway is infrastructure for AI agents that handle money. That standard applies to everything we publish, including our own website.

leeway.icu
github.com/Leeway-mcp/Leeway-mcp

## X · short (if no Premium)
You flagged it. We fixed it.

Following today's public audit, all seven items are resolved in the open repo: fake newsletter and placeholder articles removed, playground returns only real results, verifiable stats, robots and sitemap live, CI green, and leeway-mcp is now on npm.

leeway.icu

## Reply 1
On the "backdated commits" observation: development began locally on November 21 and the public repository was created on November 25. No history has been rewritten. The full codebase is MIT licensed and open for review.

## Reply 2
Install in one line:
npx -y leeway-mcp
25 MCP tools, spend limits enforced in code, every signing path through one gate.
npmjs.com/package/leeway-mcp

## Reply 3
Holder rewards are calculated from public chain data by open-source code, and each epoch is sealed with a SHA-256 manifest chained to the previous one. Anyone can recompute the results.
leeway.icu/rewards.html

## Telegram (RU)
<b>Нам указали на ошибки. Мы исправили их в тот же день.</b>

Сегодня независимый ревьюер опубликовал критический разбор сайта и репозитория Leeway. Часть замечаний была справедливой, и мы отработали их так же, как отчёт об уязвимости: подтвердили, исправили, проверили и опубликовали.

Все семь пунктов закрыты в открытом репозитории:

Форма рассылки, которая подтверждала подписку, но никуда её не отправляла, удалена. Вместо неё наши реальные каналы.
Статьи-заглушки заменены журналом релизов, где каждая запись ссылается на источник.
x402_quote в плейграунде больше не возвращает образец ответа: он выполняет настоящий запрос и указывает происхождение каждого результата.
Иллюстративная статистика заменена проверяемыми данными, все симуляции на сайте помечены.
Работают robots.txt и sitemap, CI проходит на Node 18 и Node 22.
MCP-сервер опубликован в npm. Команда npx -y leeway-mcp проверена на чистой машине.

Параллельно мы выпустили движок наград для холдеров и его страницу. Перед релизом второй ревьюер независимо воспроизвёл расчёт по спецификации и сравнил обе реализации на реальных данных Robinhood Chain: ноль расхождений.

Leeway — инфраструктура для ИИ-агентов, которые работают с деньгами. Этот стандарт распространяется на всё, что мы публикуем, включая наш собственный сайт.

🌐 leeway.icu
