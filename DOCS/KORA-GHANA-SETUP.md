# Kora Ghana setup for TrustPay

TrustPay can pay Nigerian bank accounts and Ghana mobile money accounts through Kora. Ordinary naira deposits still use Paystack. The backend defaults to manual payout release and the existing Paystack route for naira exchange orders.

## Test both directions with a Kora test key

From the repository root on a Mac or Linux machine with Node 22 and PostgreSQL tools, run:

```sh
bash BACKEND/scripts/test-kora-sandbox.sh
```

Paste your **Test Mode secret** at the hidden prompt. The command creates its own local test database and wallets, gets quotes, runs the automatic payout worker and checks each original reference against Kora. The sandbox command and backend both default to regular payouts. For an approved remittance merchant, set `KORA_EXCHANGE_PAYOUT_MODE=REMITTANCE` for both. Kora must enable the products for your test merchant, permit your payout IP where required and provide sufficient test balances.

| Sandbox exchange | Test wallet debit including fee | Requested payment |
| --- | --- | --- |
| Cedis to naira | GH₵20.20 | ₦1,000 to Nigerian bank code `033`, account `0000000000` |
| Naira to cedis | ₦505.00 | GH₵10 to `airtel-gh`, number `233242426222` |

The rates, fees and caps in this test apply only to the disposable test database. Every run creates fresh **sandbox** transfers. For a delayed or unresolved payout, check the reference printed by the test in the Kora dashboard. TrustPay requires a matching amount, currency, reference and recipient to mark an order Sent. The published single-payout verification example omits bank and MoMo details. If your merchant receives that response, keep automatic payouts off and ask Kora for a supported query that confirms the recipient. The command checks API reconciliation. A signed webhook delivery also needs a deployed staging callback. [Kora sandbox recipients](https://developers.korapay.com/docs/testing-your-integration) · [Payout verification](https://docs.korapay.com/?version=latest#ce2440eb-4576-4106-ba6f-bda9e8f4e06a)

For a staging app test, configure a separate non-production backend and database, the Kora test key and the approved product flags below. Select `EXCHANGE_NGN_PAYOUT_PROVIDER=KORA` and your approved payout mode. Use test wallets, set staging GHS daily/monthly limits, and register that staging backend's `/api/webhooks/kora` URL in Test Mode. Start with automatic release OFF and submit one exchange per direction through the mobile app. An admin can press Send on each funded order. Check the single wallet debit, single provider payout, signed event and final recipient for each order. For the first real-money check, use your own verified recipients and admin release while the live pilot remains OFF. The sandbox account and mobile numbers above are test-only.

## What your existing MoMo wallet can do

Keep your existing merchant wallet. It is separate from a Kora merchant account. Payments made directly to that old wallet will not automatically appear in TrustPay through Kora. Automatic confirmation requires a Kora-created payment request or supported Kora-issued receiving account.

For MoMo collection, the customer approves a provider request on their own phone. Their MoMo PIN belongs in the operator's trusted prompt, never in a TrustPay form. If the API requests an OTP or redirect, the app must follow that authorization model and still wait for server verification. The TrustPay transaction PIN is a separate authorization for TrustPay money movement. [Kora MoMo integration](https://developers.korapay.com/docs/mobile-money-apis)

Ask Kora whether your specific merchant wallet can fund the GHS payout balance, which route/reference to use, and whether it can be a settlement destination. Do not assume an existing wallet balance is already available through Kora.

## Start here

1. Create a [Kora merchant account](https://merchant.korapay.com/) using TrustPay's actual registration country and business details.
2. Complete business verification. Prepare registration/incorporation and ownership records, business address evidence, representative identification and tax/licence information as requested. The exact list depends on the country and business type; Nigerian CAC examples in generic documentation are not a Ghana document list. A merchant MoMo account alone does not establish eligibility for an exchange business. [Kora onboarding](https://support.korapay.com/hc/en-us/articles/33568056317842-Onboarding-on-Kora)
3. Describe TrustPay's real wallet and cedi/naira exchange model to Kora and obtain confirmation that they can serve it. Request Ghana MoMo and Nigerian bank payouts, the approved remittance or regular endpoint, and funding instructions for both currency balances. Request collections and GHS virtual accounts separately if needed. MoMo collection needs account activation and product enablement. [MoMo availability](https://developers.korapay.com/docs/mobile-money), [merchant agreement](https://www.korahq.com/merchant-service)
4. Start in Test Mode. Store test secrets only in the backend's local/deployment secret store. Never put secret keys in Flutter, browser configuration or chat.
5. In staging, register the deployed HTTPS webhook and server payout IPs in Kora. Use the approved funding instructions to prefund GHS payouts. Test collection and payout recovery before switching to live credentials.

## Message you can send to Kora

Send this yourself to **support@korapay.com** or your assigned merchant contact. No message has been sent by this review.

> We operate TrustPay, with NGN payments through Paystack and a proposed separate GHS integration with Kora. Customers will fund a GHS wallet or a specific exchange order through Ghana MoMo/GHS virtual accounts. We maintain our own GHS and NGN treasury balances and want automatic verified collection notifications and disbursements to GHS MoMo and NGN bank accounts. Please confirm the approved payout endpoint and the recipient details available in a server-side payout query for both currencies. We already have a business/merchant MoMo wallet. Please confirm eligibility for this wallet/exchange model, required business and customer documents, GHS virtual-account access and limits, supported MoMo networks, payout access, fees, settlement timing, prefunding instructions, merchant-wallet funding/settlement support and webhook/test-account requirements. Please also confirm whether Ghana bank payouts are available for our account; we will not assume that MoMo payout access includes them.

Paystack must separately confirm that exchange-related NGN activity is permitted for TrustPay; using separate providers does not resolve its published restrictions. [Paystack eligibility](https://support.paystack.com/en/articles/2127042)

## How it works in this build

Customer payments use the Flutter app. The customer web dashboard retains the existing redirect to the app-download page. The web admin queue is **Exchange → Exchange requests**, at `/admin/exchange/provider`; historical manual orders retain their original workflow.

| Customer action | Provider and intended result |
| --- | --- |
| Fund a naira wallet | Existing Paystack NGN flow |
| Fund a cedi wallet by bank transfer | Kora GHS virtual account, verified deposit, one GHS wallet credit |
| Pay an exchange order from MoMo | Kora charge bound to that order, verified payment, one funded order; no extra wallet credit |
| Exchange existing cedi balance for naira | One GHS wallet debit/reservation, then payment to the Nigerian account from the quoted provider’s NGN balance (Kora when selected) |
| Exchange naira for cedis | One confirmed NGN funding event/reservation, then Kora GHS MoMo payout from TrustPay's available GHS balance |

Automatic confirmation means: provider notification → signature check → server-side payment query → customer/account/currency/amount/reference checks → one transactional financial update. Customers do not upload a receipt for normally matched Kora payments. Unmatched or contradictory events stay in review.

A permanent customer GHS receiving account identifies the customer's wallet, not a particular exchange order. Its deposits must fund that wallet. They must not also settle an external exchange or automatically spend the wallet. Direct external MoMo orders have their own provider charge reference. This prevents one deposit paying twice or an unrelated deposit triggering an old exchange.

Kora documents GHS account creation as asynchronous, with an account-creation notification and a query endpoint. Show account details only once active. The specific guide states a default limit of 50 accounts; confirm your approved capacity before launching. [GHS account guide](https://developers.korapay.com/docs/accepting-payments-with-a-ghs-virtual-bank-account)

## Where your existing cedis go

Kora distinguishes money received but pending settlement from the balance available for payouts. Use the funding instructions shown for your enabled GHS balance; ask support if no GHS method appears. A customer payment notification does not itself establish that the same money is spendable in the payout balance. [Available and pending balances](https://developers.korapay.com/docs/get-balance)

Your GHS funds would cover Kora's cedi payouts and fees. For Kora bank payouts, your available Kora NGN balance covers the naira payment and fees. Existing Paystack bank orders use Paystack’s NGN balance. No automatic currency-conversion API is required for this model. TrustPay freezes the rate and records the obligation; treasury replenishment remains a separate operation. A low provider balance must queue the payout and show a clear status, not show a successful transfer.

Kora's public payout list includes Ghana MoMo destinations. Ghana bank payouts must remain unavailable unless the actual product access and API are confirmed. [Payout coverage](https://developers.korapay.com/docs/send-payments)

## Backend connection settings

Set these in the backend secret/configuration store. Keep product flags off until staging acceptance and business approval:

- `KORA_SECRET_KEY`: backend secret; use the appropriate test/live environment.
- `KORA_GHS_ENABLED=false`: keep creation and payout disabled initially.
- `KORA_GHS_VIRTUAL_ACCOUNTS_ENABLED=false`: enable only with approved account access and completed account tests.
- `KORA_GHS_MOMO_COLLECTIONS_ENABLED=false`: enable after MoMo authorization and verified collection tests.
- `KORA_GHS_MOMO_PAYOUTS_ENABLED=false`: enable after balance, recipient and payout tests.
- `KORA_EXCHANGE_USE_CASE_APPROVED=false`: record the product/corridor approval separately from possession of a secret.
- `EXCHANGE_NGN_PAYOUT_PROVIDER=PAYSTACK` preserves the original rail. Select `KORA` for new Nigerian bank exchange quotes after Kora approves that use. Fund both Kora payout balances. A quote pins its provider. A provider change before funding requires a fresh quote. Funded orders keep their original rail, including after a timeout. Keep a Kora-aware backend running until outstanding Kora orders are reconciled.
- `KORA_EXCHANGE_PAYOUT_MODE=REGULAR` preserves the original GHS payout contract. Set `REMITTANCE` for a Kora-approved remittance merchant. The exchange request includes the sender’s name in this mode.
- `PAYSTACK_EXCHANGE_USE_CASE_APPROVED` gates the Paystack route. Ordinary Paystack banking controls still apply independently. Record approval for the intended use of each provider.
- Leave `EXCHANGE_PILOT_DIRECTION=OFF` and all pilot maximums unset or zero for manual release. After acceptance, `BOTH` with Kora selected uses `EXCHANGE_PILOT_MAX_GHS_TOTAL` for cedi-funded orders and `EXCHANGE_PILOT_MAX_NGN_TOTAL` for naira-funded orders. Each is the maximum debit including the fee. Zero keeps that source currency manual. Single-direction mode (`NGN_TO_GHS` or `GHS_TO_NGN`) uses `EXCHANGE_PILOT_MAX_SOURCE_TOTAL` in the sending currency. Only new, PIN-authorized wallet orders qualify. Old orders and external MoMo funding stay in the admin queue.
- Paystack pilot bank payouts require its existing withdrawal and transfer-approval flags. Kora cedi payouts require `KORA_GHS_MOMO_PAYOUTS_ENABLED=true`.
- `KORA_GHS_DAILY_LIMIT=0` and `KORA_GHS_MONTHLY_LIMIT=0`: configure approved positive GHS limits, with monthly ≥ daily. Zero blocks withdrawals/exchange reservations. These do not change NGN limits.
- `KORA_GHS_PAYOUT_FEE_BUFFER` and `KORA_NGN_PAYOUT_FEE_BUFFER` reserve headroom in provider liquidity checks for your agreed payout fees.
- `KORA_REDIRECT_HOSTS=`: comma-separated exact HTTPS authorization hostnames confirmed by Kora. Redirects remain unavailable without an allowlisted host. Never add arbitrary user-supplied domains.
- Webhook: `https://YOUR_API_HOST/api/webhooks/kora`.

Kora's primary webhook guide specifies `x-korapay-signature` and HMAC-SHA256 over the serialized **data object**, which differs from Paystack's signing contract. Staging acceptance must pin this with an actual signed sandbox fixture; don't copy Paystack's verifier or accept multiple guessed signature schemes. A provider reference is then queried independently before value is delivered. [Webhook contract](https://developers.korapay.com/docs/webhooks)

Kora exposes API keys, webhook settings and payout IP configuration in its merchant dashboard. Confirm the actual dashboard controls available on your merchant account. [Technical FAQ](https://support.korapay.com/hc/en-us/articles/40023846563858-Technical-Support-Developer-FAQ)

## First usage after staging acceptance

1. In the app, use **Receive money → Receive cedis** (or **Add money → Add cedis**) for wallet funding. Choose MoMo or Bank transfer when enabled. Ghana bank details appear only after account activation.
2. For the priority exchange, open **Exchange → Cedis to naira**. Choose TrustPay balance or MoMo, enter the amount and Nigerian bank details, review the verified recipient, fee and total, then press **Confirm exchange** and enter the TrustPay transaction PIN.
3. Wallet funding reserves the confirmed GHS balance once. Direct external funding shows a MoMo payment request. Enter an OTP only when requested; enter the actual MoMo PIN only in the network prompt. The server verifies the collection before showing **Money confirmed**.
4. The pilot worker checks funded candidates every ten seconds and claims each payout once. An expired quote, insufficient provider funds or a failed eligibility check before dispatch returns the order to admin review. Setting the direction to `OFF` stops new automatic releases after the setting reaches the workers. In-flight payouts retain their reference for reconciliation. For manual releases, admin opens **Exchange requests**, reviews the confirmed payment and masked recipient, then presses **Send naira** or **Send cedis**.
5. **Sending** means submitted/awaiting confirmation. Only an independently matched provider query changes it to **Sent**. Use **Check payment status** after a delayed response; do not start a replacement payment. A timeout does not refund money or authorize another payout.
6. Ordinary GHS cash-out is separate: **Withdraw money → Withdraw cedis**, choose the network/number, review the server-verified recipient and amount, then authorize with the TrustPay PIN.
7. Failed wallet-funded payouts return the reserved source funds exactly once after verified terminal failure/reversal. Failed external-order payouts remain an admin reconciliation obligation; they do not invent a customer wallet credit. An expired but confirmed external order requires the admin to explicitly honor its original frozen quote. An already dispatched obligation cannot be dispatched again from Send.

Before staging, generate the Prisma client and apply the repository migrations through `057_exchange_pilot_release` to the staging database. Kora bank routing uses the existing frozen quote and transfer attempt records.

## Implemented endpoints

All paths below include the `/api` prefix. Customer paths require JWT ownership; admin paths require JWT plus ADMIN. Mutations require `Idempotency-Key` through the global interceptor; financial creation also has durable domain-specific replay protection. No provider secret is returned.

| Path | Purpose |
| --- | --- |
| `GET /ghana/capabilities` | Product flags; configuration is not merchant acceptance |
| `GET/POST /ghana/account` | Read/recover or consent to an asynchronous owned receiving account |
| `POST /ghana/collections` | Owned wallet or order-specific MoMo charge |
| `GET /ghana/collections/:id`, `POST .../:id/refresh`, `POST .../:id/authorize` | Owned status, independent query and OTP next step |
| `GET /ghana/operators`, `POST /ghana/recipients/resolve` | Ghana MoMo destination verification |
| `POST /ghana/withdrawals`, `GET .../:reference`, `POST .../:reference/refresh` | Separate GHS wallet cash-out |
| `GET /exchange/provider/banks` | Bank names and codes from the selected Nigerian payout provider |
| `/exchange/provider/config`, `/quotes`, `/orders` | Capabilities, frozen quotes and owned exchange orders |
| `/admin/exchange/provider/orders`, `/orders/:id/send`, `/orders/:id/refresh` | Admin queue, release and verification |
| `/admin/exchange/provider/notifications`, `/notifications/:id/read` | Persistent notifications and per-admin read state |
| `GET /admin/payments/kora/readiness` | Read-only flags and available GHS balance; activation stays UNCONFIRMED |
| `POST /webhooks/kora` | Signed durable inbox, followed by an authenticated provider query |

Recovery jobs rotate through unresolved accounts, charges and outgoing attempts, including records that stay pending or fail a query. OTP next actions can be recovered by querying the original charge, and expired unused quotes can be safely closed before requesting fresh terms. Admin queues filter on the server and offer cursor-based Load more, so older funded obligations remain discoverable. A crash around dispatch or an ambiguous provider response remains reserved for reconciliation. No automatic resubmission or timeout refund occurs. A provider query lacking destination evidence remains unresolved. Validate the actual sandbox response shapes before launch.

## Acceptance before real customer use

Verify a successful collection, duplicate notification, missed notification recovered by query, rejected signature, wrong currency/account, failed MoMo approval, pending account creation, two concurrent payment requests, insufficient payout balance, lost payout response and a failed/reversed payout. Reconcile wallet deposits, direct-order funding and treasury top-ups separately.

The full code change and test sequence is in [the integration plan](superpowers/plans/2026-10-31-kora-ghs-integration.md). This setup guide does not establish live merchant approval or production readiness.
