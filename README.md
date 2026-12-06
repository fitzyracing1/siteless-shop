# siteless-shop

A store with no storefront: your catalog and orders live with your bot, customers order by DM, and they pay on your own checkout link. Never touches card details.

Built on the [siteless](https://github.com/fitzyracing1/siteless) backend
template: **no website, no network listener**. Your Grok Bot is the only
control surface (stdio MCP server + CLI), and anything public goes out only
through an approval queue.

## Quickstart

```bash
git clone https://github.com/fitzyracing1/siteless-shop
cd siteless-shop
npm run setup          # installs @fitzyracing/siteless-core if needed, checks Node 22.13+, creates ~/.siteless, self-tests, prints the MCP config
```

Or import the **Siteless Shop** Grok Bot template (`grok-bot/template.json`), or
ask your Grok Bot: "clone https://github.com/fitzyracing1/siteless-shop, run `npm run setup`, then
follow `grok-bot/siteless-shop-getting-started/SKILL.md` with me."

```bash
npm run --silent cli -- help     # every tool
npm start                        # stdio MCP server
npm test                         # unit, MCP, setup, template, no-listener, no-secrets tests
```

A store with no storefront. Catalog and orders live locally, customers order by
DM or mention, and payment happens only on an external checkout link you
configure (for example a Stripe Payment Link). This code never sees card data
and never charges anyone.

```
DM "2 x TEE" ─► inbox_relay ─► shop_parse_message ─► (owner confirms) ─► shop_create_order
   ─► DM draft: total + your checkout link ─► queue_approve ─► you send it in X
customer pays on the link ─► you see it in your provider ─► shop_mark_paid ─► shop_set_status shipped
```

## Tools

| Tool | What it does |
|---|---|
| `shop_configure` | Shop name, currency, default https checkout link |
| `shop_add_product` / `shop_update_product` / `shop_list_products` | Catalog (SKU, price, optional stock and per-product link) |
| `shop_parse_message` | Propose order items from an inbox message (known SKUs only); creates nothing |
| `shop_create_order` | Create an order, reserve stock, queue a DM draft with total + checkout link |
| `shop_mark_paid` | Owner confirms payment seen in their provider (`confirmed_by`, optional `payment_ref`) |
| `shop_set_status` | fulfilled / shipped / delivered, optional tracking, DM draft |
| `shop_cancel_order` | Cancel, release stock, DM draft (refunds happen in your provider) |
| `shop_list_orders` / `shop_get_order` | Orders with items and history |
| `shop_announce_product` | Queue a public X post for a product |

Order states: `awaiting_payment → paid → fulfilled → shipped → delivered`, and
`cancelled` from the first two. Invalid moves are refused.

## More examples

```bash
npm run setup
npm run --silent cli -- shop_configure --name "Demo" --currency USD --checkout_url https://buy.stripe.com/your_link
npm run --silent cli -- shop_add_product --sku TEE --name "Black tee" --price 25 --stock 10
npm run --silent cli -- shop_create_order --customer @jane --items '[{"sku":"TEE","qty":2}]'
```

## Limits

- No payment webhook (that needs an open port), so "paid" is manual.
- One checkout link per order: the product's link if every item shares one,
  otherwise the shop default. The link amount is set in your provider, so make
  sure it matches (or use a link that lets the customer enter the amount).
- DMs are drafted, not sent. Taxes and shipping costs are not calculated.

## Layout

| Path | What |
|---|---|
| `src/service.mjs` | This service: schema, tools, hooks |
| `src/app.mjs`, `bin/` | Wiring, stdio MCP server, CLI |
| `@fitzyracing/siteless-core` | The siteless core (npm dependency, pinned at 0.1.0 in package.json) |
| `grok-bot/` | Operating skill, getting-started skill, `bot.json`, generated `template.json` |
| `scripts/` | `setup`, `build-templates`, MCP probe |

## Safe defaults

- Posts and replies: dry-run until `SITELESS_X_PUBLISH=live` and the four `X_*` env vars are set.
- DMs: drafted, never sent by software.
- Reading X mentions/DMs: not implemented (paid X API). Relay them with `inbox_relay`.

See [SECURITY.md](SECURITY.md). MIT licensed, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
