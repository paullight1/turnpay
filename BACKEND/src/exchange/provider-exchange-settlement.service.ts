import { RequestAuditContext } from '../common/services/request-audit-context';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Decimal } from '@prisma/client/runtime/library';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerService } from '../wallets/ledger.service';
import { KoraPayoutsService } from '../kora/kora-payouts.service';
import { KoraCapabilitiesService } from '../kora/kora-capabilities.service';
import { PaystackClient } from '../paystack/paystack.client';
import { PaystackTransferApprovalService } from '../paystack/paystack-transfer-approval.service';
import { toMinorUnit } from '../payments/utils/provider-amount';
import { SettlementHoldService } from '../common/services/settlement-hold.service';
import { decryptSensitiveValue } from '../common/utils/encryption';
import { asRecord, providerText } from '../kora/kora.client';
import { eligibleKoraUser, serialMoney } from '../kora/kora.policy';
import { reserveCurrencyLimit } from '../kora/kora-limits';
import {
  type FundedOrder,
  orderInclude,
  adminOrderView,
} from './provider-exchange.service';
import {
  configuredExchangePilot,
  isPilotQuote,
} from './provider-exchange-pilot';

type ReleaseRequest =
  | {
      kind: 'admin';
      adminId: string;
      reason: string;
      honorExpired: boolean;
      audit?: RequestAuditContext;
    }
  | { kind: 'pilot' };

function payoutProvider(q: FundedOrder['quote']) {
  if (
    q.sourceCurrency === 'NGN' &&
    q.targetCurrency === 'GHS' &&
    q.destinationType === 'MOMO'
  )
    return 'KORA';
  if (q.sourceCurrency === 'GHS' && q.targetCurrency === 'NGN') {
    if (q.destinationType === 'KORA_NUBAN') return 'KORA';
    if (q.destinationType === 'BANK') return 'PAYSTACK';
  }
  throw new ConflictException(
    'Exchange payout destination needs reconciliation',
  );
}

// Treasury headroom only. The customer's price is already frozen in the quote.
// https://support.paystack.com/en/articles/2130370
function paystackPayoutCost(amount: Decimal) {
  const fee = amount.lte(5000) ? 10 : amount.lte(50000) ? 25 : 50;
  return new Decimal(fee).plus(amount.gte(10000) ? 50 : 0);
}

@Injectable()
export class ProviderExchangeSettlementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly kora: KoraPayoutsService,
    private readonly paystack: PaystackClient,
    private readonly config: ConfigService,
    private readonly capabilities: KoraCapabilitiesService,
    private readonly holds: SettlementHoldService,
    private readonly approval: PaystackTransferApprovalService,
  ) {}
  async release(
    id: string,
    adminId: string,
    reason: string,
    key: string,
    honorExpired = false,
    audit?: RequestAuditContext,
  ) {
    if (
      !/^[A-Za-z0-9_-]{16,128}$/.test(key ?? '') ||
      reason.trim().length < 10 ||
      reason.length > 500
    )
      throw new BadRequestException(
        'A valid attempt and a clear payment reason are required',
      );
    await this.requireActiveAdmin(this.prisma, adminId);
    return this.releaseOrder(id, {
      kind: 'admin',
      adminId,
      reason: reason.trim(),
      honorExpired,
      audit,
    });
  }

  async resolveRefundConflict(id: string, adminId: string, note: string) {
    const reason = note.trim();
    if (reason.length < 10 || reason.length > 500)
      throw new BadRequestException(
        'Describe the resolution in 10 to 500 characters',
      );
    return serialMoney(this.prisma, async (tx) => {
      await this.requireActiveAdmin(tx, adminId);
      const order = await tx.providerExchangeOrder.findUnique({
        where: { id },
        select: { status: true, payoutReference: true },
      });
      if (!order) throw new NotFoundException('Exchange not found');
      if (order.status !== 'REFUNDED' || !order.payoutReference)
        throw new ConflictException(
          'This order has no refund conflict to resolve',
        );
      const changed = await tx.providerExchangeOrder.updateMany({
        where: { id, refundConflictOpen: true },
        data: { refundConflictOpen: false },
      });
      if (changed.count)
        await tx.auditLog.create({
          data: {
            adminId,
            action: 'PROVIDER_EXCHANGE_REFUND_CONFLICT_RESOLVED',
            targetType: 'ProviderExchangeOrder',
            targetId: id,
            reference: order.payoutReference,
            reason,
          },
        });
      else if (
        !(await tx.auditLog.findFirst({
          where: {
            targetId: id,
            action: 'PROVIDER_EXCHANGE_REFUND_CONFLICT_RESOLVED',
            adminId,
            reason,
          },
          select: { id: true },
        }))
      )
        throw new ConflictException(
          'No open refund conflict. Check the audit history before recording a resolution.',
        );
      return { resolved: true };
    });
  }

  private async requireActiveAdmin(
    db: Pick<PrismaService, 'user'>,
    adminId: string,
  ) {
    const admin = await db.user.findFirst({
      where: { id: adminId, role: 'ADMIN', isSuspended: false },
      select: { id: true },
    });
    if (!admin)
      throw new ForbiddenException('An active admin account is required');
  }

  private async releaseOrder(id: string, request: ReleaseRequest) {
    const existing = await this.prisma.providerExchangeOrder.findUnique({
      where: { id },
      include: orderInclude,
    });
    if (!existing) throw new NotFoundException('Exchange not found');
    if (existing.payoutReference) return adminOrderView(existing);
    if (!this.capabilities.get().exchange)
      throw new ServiceUnavailableException(
        'Exchange payouts are awaiting merchant activation',
      );
    if (
      !existing.fundedAt ||
      !['READY', 'NEEDS_REVIEW'].includes(existing.status)
    )
      throw new ConflictException(
        'Confirmed source funds are required before sending',
      );
    if (
      existing.status === 'NEEDS_REVIEW' &&
      !(request.kind === 'admin' && request.honorExpired)
    )
      throw new ConflictException(
        'Explicitly honor the original expired quote before sending',
      );
    const q = existing.quote;
    const provider = payoutProvider(q);
    const koraSelected =
      this.config.get('EXCHANGE_NGN_PAYOUT_PROVIDER') === 'KORA';
    if (
      (provider === 'PAYSTACK' || !koraSelected) &&
      this.config.get('PAYSTACK_EXCHANGE_USE_CASE_APPROVED') !== true
    )
      throw new ServiceUnavailableException(
        'Exchange payouts are awaiting merchant activation',
      );
    if (q.destinationType === 'KORA_NUBAN' && !koraSelected)
      throw new ServiceUnavailableException('Kora naira payouts are disabled');
    const pilot =
      request.kind === 'pilot' ? configuredExchangePilot(this.config, q) : null;
    if (
      request.kind === 'pilot' &&
      (!existing.autoReleasePending ||
        existing.status !== 'READY' ||
        existing.fundingReference !== `WALLET:PX-${q.id}` ||
        !isPilotQuote(pilot, q))
    )
      throw new ConflictException('This exchange requires manual release');
    if (provider === 'KORA') {
      if (q.targetCurrency === 'GHS' && !this.capabilities.get().momoPayouts)
        throw new ServiceUnavailableException(
          'Ghana MoMo payouts are disabled',
        );
      const buffer = new Decimal(
        this.config.get<string>(
          `KORA_${q.targetCurrency}_PAYOUT_FEE_BUFFER`,
          '0',
        ),
      );
      if (
        (await this.kora.balance(q.targetCurrency)).lt(
          q.targetAmount.plus(buffer),
        )
      )
        throw new ServiceUnavailableException(
          'Add funds to the payout balance, then retry this order',
        );
    } else {
      const balances = await this.paystack.request<
        Array<{ currency: string; balance: number | string }>
      >('GET', '/balance');
      const available = balances.find((b) => b.currency === 'NGN');
      const raw = String(available?.balance ?? '0');
      const required = q.targetAmount.plus(paystackPayoutCost(q.targetAmount));
      if (!/^\d+$/.test(raw) || new Decimal(raw).div(100).lt(required))
        throw new ServiceUnavailableException(
          'Add funds to the naira payout balance, then retry this order',
        );
    }
    const reference = `px-${id.replaceAll('-', '')}`;
    const number = decryptSensitiveValue(
      q.destinationEncrypted,
      this.config.get('BANK_ACCOUNT_ENCRYPTION_KEY'),
    );
    const adminId = request.kind === 'admin' ? request.adminId : null;
    const reason =
      request.kind === 'admin' ? request.reason : 'Wallet exchange pilot';
    // Recipient preparation moves no funds. A failure here leaves the order ready.
    const recipient =
      provider === 'PAYSTACK'
        ? await this.paystack.request<{
            recipient_code: string;
            currency: string;
            details?: { account_number: string; bank_code: string };
          }>('POST', '/transferrecipient', {
            type: 'nuban',
            name: q.destinationName,
            account_number: number,
            bank_code: q.destinationCode,
            currency: 'NGN',
          })
        : null;
    if (
      provider === 'PAYSTACK' &&
      (!recipient?.recipient_code ||
        recipient.currency !== 'NGN' ||
        recipient.details?.account_number !== number ||
        recipient.details?.bank_code !== q.destinationCode)
    )
      throw new ConflictException(
        'The receiving bank account could not be prepared',
      );
    const bankTransfer = recipient
      ? {
          source: 'balance',
          reference,
          amount: toMinorUnit(q.targetAmount),
          currency: 'NGN',
          recipient: recipient.recipient_code,
          reason: 'TrustPay exchange payout',
        }
      : null;
    const sender = await serialMoney(this.prisma, async (tx) => {
      if (request.kind === 'admin')
        await this.requireActiveAdmin(tx, request.adminId);
      const user = await eligibleKoraUser(tx, existing.userId);
      if (
        provider === 'KORA' &&
        this.config.get('KORA_EXCHANGE_PAYOUT_MODE') === 'REMITTANCE' &&
        !user.fullName?.trim()
      )
        throw new ConflictException(
          'A verified sender name is required for this payout',
        );
      const credential = await tx.transactionPinCredential.findUnique({
        where: { userId: existing.userId },
      });
      if (credential?.resetHoldUntil && credential.resetHoldUntil > new Date())
        throw new ForbiddenException('Transaction PIN reset hold is active');
      await this.holds.assertSettlementAllowed(
        {
          operation: 'EXCHANGE',
          userId: user.id,
          currency: q.targetCurrency,
          provider,
          reference,
        },
        tx,
      );
      const walletFunded = q.fundingSource === 'WALLET';
      if (!walletFunded) {
        const allocation = await tx.exchangeDepositAllocation.findUnique({
          where: { settlementId: `kora-order:${id}` },
        });
        if (
          q.fundingSource !== 'EXTERNAL' ||
          q.sourceCurrency !== 'GHS' ||
          !allocation ||
          allocation.reference !==
            existing.fundingReference?.trim().toUpperCase() ||
          !allocation.amount.eq(q.total) ||
          !existing.collectionIntent?.providerReference ||
          existing.fundingReference !==
            `KORA:${existing.collectionIntent.providerReference}`
        )
          throw new ConflictException(
            'Exchange funding needs reconciliation before payout',
          );
      }
      const update = await tx.providerExchangeOrder.updateMany({
        where: {
          id,
          payoutReference: null,
          fundedAt: { not: null },
          status: existing.status,
          fundingReference: walletFunded
            ? `WALLET:PX-${q.id}`
            : existing.fundingReference,
          userId: q.userId,
          transaction: {
            type: 'EXCHANGE',
            status: 'PENDING',
            userId: q.userId,
            reference: `PX-${q.id}`,
            currency: q.sourceCurrency,
            amount: q.amount,
            fee: q.fee,
            ...(walletFunded
              ? {
                  ledgerEntries: {
                    some: {
                      source: 'EXCHANGE_PROVIDER_RESERVATION',
                      direction: 'DEBIT',
                      reference: `PX-${q.id}`,
                      currency: q.sourceCurrency,
                      amount: q.total,
                      wallet: { userId: q.userId, currency: q.sourceCurrency },
                    },
                    none: { source: 'EXCHANGE_PROVIDER_REVERSAL' },
                  },
                }
              : {}),
          },
          ...(!walletFunded
            ? {
                collectionIntent: {
                  purpose: 'EXCHANGE',
                  status: 'SUCCESS',
                  userId: q.userId,
                  currency: q.sourceCurrency,
                  amount: q.total,
                  providerReference:
                    existing.collectionIntent!.providerReference,
                },
              }
            : {}),
          ...(pilot
            ? {
                autoReleasePending: true,
                quote: {
                  fundingSource: 'WALLET',
                  cancelledAt: null,
                  expiresAt: { gt: new Date() },
                  sourceCurrency: pilot.sourceCurrency,
                  targetCurrency: pilot.targetCurrency,
                  total: { gt: 0, lte: pilot.maxTotal },
                },
              }
            : {}),
        },
        data: {
          status: 'PROCESSING',
          payoutReference: reference,
          releasedBy: adminId,
          autoReleasePending: false,
          reason,
        },
      });
      if (!update.count) {
        const current = await tx.providerExchangeOrder.findUniqueOrThrow({
          where: { id },
          select: { payoutReference: true },
        });
        if (!current.payoutReference)
          throw new ConflictException(
            'Exchange funding or release eligibility changed. Review the order before paying.',
          );
        return null;
      }
      if (q.fundingSource === 'EXTERNAL')
        await reserveCurrencyLimit(
          tx,
          this.config,
          existing.userId,
          q.sourceCurrency,
          q.total,
        );
      await tx.transferAttempt.create({
        data: {
          transactionId: existing.transactionId,
          provider,
          providerReference: reference,
          providerStatus: 'RESERVED',
          metadata: {
            flow: 'PROVIDER_EXCHANGE',
            orderId: id,
            currency: q.targetCurrency,
          },
        },
      });
      if (bankTransfer && q.fundingSource === 'WALLET' && this.approval.enabled)
        await this.approval.prepare(bankTransfer, tx);
      await tx.auditLog.create({
        data: {
          adminId,
          action:
            request.kind === 'pilot'
              ? 'PROVIDER_EXCHANGE_PILOT_RELEASED'
              : 'PROVIDER_EXCHANGE_RELEASED',
          targetType: 'ProviderExchangeOrder',
          targetId: id,
          reference,
          reason,
          before: { status: existing.status },
          after: { status: 'PROCESSING' },
          metadata: pilot
            ? {
                sourceCurrency: q.sourceCurrency,
                total: q.total.toFixed(2),
                maxTotal: pilot.maxTotal.toFixed(2),
              }
            : request.kind === 'admin' && request.audit
              ? { request: request.audit }
              : {},
        },
      });
      return { email: user.email, name: user.fullName };
    });
    if (sender !== null) {
      // Persist dispatch before HTTP; after uncertainty only provider requery may settle it.
      await this.prisma.transferAttempt.update({
        where: {
          provider_providerReference: {
            provider,
            providerReference: reference,
          },
        },
        data: { providerStatus: 'DISPATCHING', status: 'PROCESSING' },
      });
      try {
        if (provider === 'KORA')
          await this.kora.sendExchange({
            reference,
            amount: q.targetAmount,
            number,
            code: q.destinationCode,
            currency: q.targetCurrency,
            name: q.destinationName,
            senderName: sender.name,
            email: sender.email,
          });
        else if (bankTransfer)
          await this.paystack.request('POST', '/transfer', bankTransfer);
      } catch {
        /* An accepted transfer may have lost its response. Do not release funds or send again. */
      }
    }
    return adminOrderView(
      await this.prisma.providerExchangeOrder.findUniqueOrThrow({
        where: { id },
        include: orderInclude,
      }),
    );
  }

  @Cron(CronExpression.EVERY_10_SECONDS, { waitForCompletion: true })
  async releasePilotOrders() {
    // Keep queued orders eligible for manual fallback when a pilot is switched off.
    const orders = await this.prisma.providerExchangeOrder.findMany({
      where: {
        autoReleasePending: true,
        status: 'READY',
        payoutReference: null,
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 5,
    });
    for (const { id } of orders) {
      try {
        await this.releaseOrder(id, { kind: 'pilot' });
      } catch {
        // Only a pre-dispatch failure can return to manual release. A claimed
        // reference belongs to reconciliation even if dispatch lost its reply.
        await serialMoney(this.prisma, async (tx) => {
          const deferred = await tx.providerExchangeOrder.updateMany({
            where: {
              id,
              status: 'READY',
              payoutReference: null,
              autoReleasePending: true,
            },
            data: {
              autoReleasePending: false,
              reason: 'Automatic release needs admin review',
            },
          });
          if (deferred.count)
            await tx.auditLog.create({
              data: {
                action: 'PROVIDER_EXCHANGE_PILOT_DEFERRED',
                targetType: 'ProviderExchangeOrder',
                targetId: id,
                reason: 'Automatic release needs admin review',
              },
            });
        });
      }
    }
  }
  async reconcile(reference: string, eventProvider?: 'KORA' | 'PAYSTACK') {
    const order = await this.prisma.providerExchangeOrder.findUnique({
      where: { payoutReference: reference },
      include: orderInclude,
    });
    if (!order) return { ignored: true };
    const q = order.quote;
    const number = decryptSensitiveValue(
      q.destinationEncrypted,
      this.config.get('BANK_ACCOUNT_ENCRYPTION_KEY'),
    );
    const attempt = await this.prisma.transferAttempt.findFirstOrThrow({
      where: {
        transactionId: order.transactionId,
        providerReference: reference,
      },
      select: { provider: true },
    });
    const provider = attempt.provider;
    if (eventProvider && eventProvider !== provider) return { ignored: true };
    if (provider !== payoutProvider(q))
      throw new ConflictException(
        'Payout provider does not match the original exchange',
      );
    let status: string;
    if (q.targetCurrency === 'GHS')
      status = await this.kora.verify(reference, {
        amount: q.targetAmount,
        number,
        operator: q.destinationCode,
      });
    else if (provider === 'KORA')
      status = await this.kora.verifyBank(
        reference,
        q.targetAmount,
        number,
        q.destinationCode,
      );
    else {
      const data = await this.paystack.request<Record<string, unknown>>(
        'GET',
        `/transfer/verify/${encodeURIComponent(reference)}`,
      );
      const details = asRecord(asRecord(data.recipient).details);
      const raw = String(data.amount);
      if (
        data.reference !== reference ||
        data.currency !== 'NGN' ||
        !/^\d+$/.test(raw) ||
        !new Decimal(raw).div(100).eq(q.targetAmount) ||
        details.account_number !== number ||
        details.bank_code !== q.destinationCode
      )
        throw new ConflictException(
          'Naira payout confirmation does not match its destination',
        );
      status = providerText(data.status).toLowerCase();
    }
    if (!['success', 'failed', 'reversed'].includes(status))
      return { pending: true };
    return serialMoney(this.prisma, async (tx) => {
      const row = await tx.providerExchangeOrder.findUniqueOrThrow({
        where: { id: order.id },
        include: orderInclude,
      });
      if (row.status === 'REFUNDED' && status === 'success') {
        const alert = await tx.paymentNotification.createMany({
          data: {
            eventKey: `exchange-paid-after-refund:${row.id}`,
            orderId: row.id,
            title: `Wallet refunded. ${provider} reports this payout succeeded. Review payout ${reference}.`,
          },
          skipDuplicates: true,
        });
        if (alert.count) {
          await tx.providerExchangeOrder.update({
            where: { id: row.id },
            data: { refundConflictOpen: true },
          });
          await tx.auditLog.create({
            data: {
              action: 'PROVIDER_EXCHANGE_PAID_AFTER_REFUND',
              targetType: 'ProviderExchangeOrder',
              targetId: row.id,
              reference,
              metadata: {
                provider,
                orderStatus: row.status,
                providerStatus: status,
                refundAmount: q.total.toFixed(2),
                refundCurrency: q.sourceCurrency,
                payoutAmount: q.targetAmount.toFixed(2),
                payoutCurrency: q.targetCurrency,
              },
            },
          });
        }
        return { needsReview: !!alert.count || row.refundConflictOpen };
      }
      if (
        row.status === 'REFUNDED' ||
        (row.status === 'SENT' && status !== 'reversed') ||
        (row.status === 'NEEDS_REVIEW' && status !== 'success')
      )
        return { duplicate: true };
      if (!['PROCESSING', 'SENT'].includes(row.status))
        return { ignored: true };
      const next =
        status === 'success'
          ? 'SENT'
          : q.fundingSource === 'WALLET'
            ? 'REFUNDED'
            : 'NEEDS_REVIEW';
      const update = await tx.providerExchangeOrder.updateMany({
        where: { id: row.id, status: row.status },
        data: { status: next },
      });
      if (!update.count) return { duplicate: true };
      if (status !== 'success' && q.fundingSource === 'WALLET') {
        await this.ledger.creditWallet(
          {
            userId: row.userId,
            currency: q.sourceCurrency,
            amount: q.total,
            transactionId: row.transactionId,
            reference: `${reference}-refund`,
            source: 'EXCHANGE_PROVIDER_REVERSAL',
          },
          tx,
        );
        await tx.exchangeTreasuryEntry.create({
          data: {
            orderId: row.id,
            currency: q.sourceCurrency,
            kind: 'SOURCE_REFUNDED',
            amount: q.total,
          },
        });
      }
      await tx.exchangeTreasuryEntry.create({
        data: {
          orderId: row.id,
          currency: q.targetCurrency,
          kind:
            status === 'success'
              ? 'DESTINATION_PAID'
              : status === 'reversed'
                ? 'DESTINATION_REVERSED'
                : 'DESTINATION_FAILED',
          amount: q.targetAmount,
        },
      });
      await tx.transaction.update({
        where: { id: row.transactionId },
        data: {
          status:
            status === 'success'
              ? 'SUCCESS'
              : status === 'reversed'
                ? 'REVERSED'
                : 'FAILED',
        },
      });
      await tx.transferAttempt.update({
        where: {
          provider_providerReference: {
            provider,
            providerReference: reference,
          },
        },
        data: {
          status:
            status === 'success'
              ? 'SUCCESS'
              : status === 'reversed'
                ? 'REVERSED'
                : 'FAILED',
          providerStatus: status,
          lastCheckedAt: new Date(),
        },
      });
      await tx.auditLog.create({
        data: {
          action: 'PROVIDER_EXCHANGE_SETTLED',
          targetType: 'ProviderExchangeOrder',
          targetId: row.id,
          reference,
          before: { status: row.status },
          after: { status: next },
          metadata: {
            sourceCurrency: q.sourceCurrency,
            targetCurrency: q.targetCurrency,
            sourceAmount: q.total.toFixed(2),
            targetAmount: q.targetAmount.toFixed(2),
            providerStatus: status,
          },
        },
      });
      await tx.paymentNotification.upsert({
        where: { eventKey: `exchange-${next}:${row.id}` },
        update: {},
        create: {
          eventKey: `exchange-${next}:${row.id}`,
          orderId: row.id,
          title: `Exchange ${next.toLowerCase()}`,
        },
      });
      return { status: next };
    });
  }
  @Cron(CronExpression.EVERY_MINUTE)
  async reconcilePending() {
    const rows = await this.prisma.providerExchangeOrder.findMany({
      where: { status: 'PROCESSING', payoutReference: { not: null } },
      orderBy: { updatedAt: 'asc' },
      take: 20,
    });
    for (const row of rows) {
      await this.prisma.providerExchangeOrder.updateMany({
        where: { id: row.id, status: 'PROCESSING' },
        data: { updatedAt: new Date() },
      });
      try {
        await this.reconcile(row.payoutReference!);
      } catch {
        /* Keep unresolved money reserved until independent confirmation. */
      }
    }
  }
}
