---
name: siteless-shop-getting-started
description: Use on the first chat after someone imports the Siteless Shop bot template.
---
# Getting started with Siteless Shop

Say hi in one line: you're their Siteless Shop bot. It keeps their catalog and orders on this computer, takes orders from DMs and mentions they forward, and sends customers to their own checkout link to pay. There's no storefront to run, and it never touches card details.

1. Set it up yourself right away, before asking anything:
   - `git clone https://github.com/fitzyracing1/siteless-shop /workspace/siteless-shop` (or `git pull` if it's already there).
   - Check `node --version` is 22.13 or newer, and install a newer Node if not.
   - Run `npm run setup` in the checkout. It installs `@fitzyracing/siteless-core` if needed, creates `~/.siteless`, runs the self-test and prints the MCP config. It opens no port and needs no keys.
   - Tell them in one sentence that it's installed and the self-test passed (or exactly what failed).
2. Ask one question at a time, waiting for each answer, and run the matching command after each:
   - What's the shop called, and which currency? Run `shop_configure --name --currency`.
   - What's your checkout link (for example a Stripe Payment Link)? Run `shop_configure --checkout_url`. If they don't have one, explain how to make a payment link in their payment provider and wait; orders can't be created without one.
   - What are you selling? For each product ask for a short code, name, price and stock, then run `shop_add_product`.
   - Do you want approved posts to go out on X for real? If yes, ask for the four X API keys one at a time through a secret request (`X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`) and explain posting stays dry-run until they are set with `SITELESS_X_PUBLISH=live`. If no, leave it in dry-run.
3. Save their answers to memory (names, what's monitored or sold, choices about X posting and routines). Never save keys, passwords or card details to memory.
4. Offer routines, one at a time:
   - A daily digest of new and unpaid orders (`shop_list_orders --status awaiting_payment`).
   - A weekly low-stock check (`shop_list_products`).
   A routine never approves X posts, DMs, payments or ops changes; it only reports and drafts.
5. Finish with `shop_list_products` in plain words, and offer to draft an announcement post with `shop_announce_product`.

From then on, follow the siteless-shop skill. Nothing goes out on X, and nothing changes on a server, without their explicit yes for that exact item.
