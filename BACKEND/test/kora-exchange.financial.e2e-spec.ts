import { HttpService } from '@nestjs/axios';
import { KoraClient } from '../src/kora/kora.client';
import { KoraCollectionsService } from '../src/kora/kora-collections.service';
import { GhsWithdrawalsService } from '../src/kora/ghs-withdrawals.service';
import { PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PaystackTransferApprovalService } from '../src/paystack/paystack-transfer-approval.service';
import { ProviderExchangeService } from '../src/exchange/provider-exchange.service';
import { ProviderExchangeSettlementService } from '../src/exchange/provider-exchange-settlement.service';
import { KoraPayoutsService } from '../src/kora/kora-payouts.service';
import { LedgerService } from '../src/wallets/ledger.service';
import { SettlementHoldService } from '../src/common/services/settlement-hold.service';
import {
  createFinancialTestPrisma,
  createFinancialTransferFixture,
  cleanupFinancialTransferFixture,
  walletBalance,
} from './support/transfer-fixtures';

describe('Provider exchange financial integrity', () => {
  let db: PrismaClient;
  let fixture: Awaited<ReturnType<typeof createFinancialTransferFixture>>;
  let service: ProviderExchangeService;
  let settlement: ProviderExchangeSettlementService;
  let paystack: { configured: boolean; request: jest.Mock };
  let kora: { request: jest.Mock };
  let withdrawals: GhsWithdrawalsService;
  let approval: PaystackTransferApprovalService;
  let rateLookup: { getRate: jest.Mock; assertQuoteSafe: jest.Mock };
  let verification: Record<string, unknown>;
  const settings = {
    BANK_ACCOUNT_ENCRYPTION_KEY: 'synthetic-test-secret',
    PAYSTACK_EXCHANGE_USE_CASE_APPROVED: true,
    KORA_EXCHANGE_USE_CASE_APPROVED: true,
    KORA_GHS_ENABLED: true,
    WITHDRAWALS_ENABLED: false,
    PAYSTACK_TRANSFER_APPROVAL_ENABLED: false,
    PAYSTACK_SECRET_KEY: 'sk_test_synthetic',
    KORA_GHS_DAILY_LIMIT: '10000',
    KORA_GHS_MONTHLY_LIMIT: '100000',
    EXCHANGE_NGN_PAYOUT_PROVIDER: 'PAYSTACK',
    KORA_EXCHANGE_PAYOUT_MODE: 'REGULAR',
    KORA_NGN_PAYOUT_FEE_BUFFER: '0',
    EXCHANGE_PILOT_MAX_GHS_TOTAL: '0',
    EXCHANGE_PILOT_MAX_NGN_TOTAL: '0',
    EXCHANGE_PILOT_DIRECTION: 'OFF',
    EXCHANGE_PILOT_MAX_SOURCE_TOTAL: '0',
  };
  const config = new ConfigService(settings);
  beforeAll(async () => {
    db = createFinancialTestPrisma();
    await db.$connect();
  });
  beforeEach(async () => {
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'PAYSTACK';
    settings.KORA_NGN_PAYOUT_FEE_BUFFER = '0';
    settings.KORA_EXCHANGE_PAYOUT_MODE = 'REGULAR';
    settings.EXCHANGE_PILOT_MAX_GHS_TOTAL = '0';
    settings.EXCHANGE_PILOT_MAX_NGN_TOTAL = '0';
    settings.EXCHANGE_PILOT_DIRECTION = 'OFF';
    settings.EXCHANGE_PILOT_MAX_SOURCE_TOTAL = '0';
    settings.PAYSTACK_EXCHANGE_USE_CASE_APPROVED = true;
    settings.WITHDRAWALS_ENABLED = false;
    settings.PAYSTACK_TRANSFER_APPROVAL_ENABLED = false;
    fixture = await createFinancialTransferFixture(db, {
      createPolicies: false,
    });
    verification = {};
    paystack = {
      configured: true,
      request: jest
        .fn()
        .mockImplementation(async (method: string, path: string) => {
          if (path === '/bank/resolve')
            return {
              account_name: 'Verified Receiver',
              account_number: '0123456789',
            };
          if (path === '/transferrecipient')
            return {
              recipient_code: 'RCP_synthetic',
              currency: 'NGN',
              details: { account_number: '0123456789', bank_code: '058' },
            };
          if (path === '/transfer') return { status: 'pending' };
          if (path.startsWith('/transfer/verify/')) return verification;
          if (path === '/balance')
            return [{ currency: 'NGN', balance: 1000000000 }];
          throw new Error('Unexpected test path');
        }),
    };
    kora = {
      request: jest
        .fn()
        .mockImplementation(async (_method: string, path: string) => {
          if (path === '/misc/banks')
            return [{ name: 'Test Bank', code: '058' }];
          if (path === '/misc/banks/resolve')
            return {
              bank_code: '058',
              account_number: '0123456789',
              account_name: 'Verified Receiver',
            };
          if (path === '/misc/mobile-money')
            return [{ slug: 'mtn-gh', code: '0004', name: 'MTN Ghana' }];
          if (path === '/misc/mobile-money/resolve')
            return {
              account_name: 'Verified Receiver',
              phone_number: '233241234567',
              mobile_money_code: '0004',
            };
          if (path === '/balances')
            return {
              GHS: { available_balance: '100000.00' },
              NGN: { available_balance: '100000.00' },
            };
          if (path.startsWith('/transactions/')) return verification;
          return {};
        }),
    };
    const capabilities = {
      get: () => ({ exchange: true, momoPayouts: true, momoCollections: true }),
    };
    const ledger = new LedgerService(db as never);
    const hold = new SettlementHoldService(db as never);
    rateLookup = {
      assertQuoteSafe: jest.fn().mockResolvedValue(undefined),
      getRate: jest
        .fn()
        .mockResolvedValue({ rate: 100, markup: 0, isStale: false }),
    };
    service = new ProviderExchangeService(
      db as never,
      ledger,
      rateLookup as never,
      { verifyRequired: jest.fn() } as never,
      config,
      capabilities as never,
      kora as never,
      paystack as never,
      hold,
      new KoraPayoutsService(kora as never, config),
    );
    withdrawals = new GhsWithdrawalsService(
      db as never,
      ledger,
      { verifyRequired: jest.fn() } as never,
      config,
      capabilities as never,
      new KoraPayoutsService(kora as never, config),
      hold,
    );
    approval = new PaystackTransferApprovalService(db as never, config, hold);
    settlement = new ProviderExchangeSettlementService(
      db as never,
      ledger,
      new KoraPayoutsService(kora as never, config),
      paystack as never,
      config,
      capabilities as never,
      hold,
      approval,
    );
  });
  afterEach(async () => {
    const ids = Object.values(fixture.users).map((u) => u.id);
    const orders = await db.providerExchangeOrder.findMany({
      where: { userId: { in: ids } },
    });
    const orderIds = orders.map((o) => o.id);
    await db.auditLog.deleteMany({
      where: {
        targetType: 'ProviderExchangeOrder',
        targetId: { in: orderIds },
      },
    });
    await db.exchangeDepositAllocation.deleteMany({
      where: { settlementId: { in: orderIds.map((id) => `kora-order:${id}`) } },
    });
    await db.providerEvent.deleteMany({
      where: {
        provider: 'KORA',
        providerReference: { in: orderIds.map((id) => `KPY-${id}`) },
      },
    });
    await db.koraCollectionIntent.deleteMany({
      where: { userId: { in: ids } },
    });
    await db.paymentNotification.deleteMany({
      where: { orderId: { in: orderIds } },
    });
    await db.exchangeTreasuryEntry.deleteMany({
      where: { orderId: { in: orderIds } },
    });
    await db.providerExchangeOrder.deleteMany({
      where: { id: { in: orderIds } },
    });
    await db.providerExchangeQuote.deleteMany({
      where: { userId: { in: ids } },
    });
    await db.currencyLimitUsage.deleteMany({ where: { userId: { in: ids } } });
    await db.transferAttempt.deleteMany({
      where: { transaction: { userId: { in: ids } } },
    });
    await cleanupFinancialTransferFixture(db, fixture);
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  const quote = () =>
    service.quote(fixture.users.sender.id, {
      sourceCurrency: 'GHS',
      fundingSource: 'WALLET',
      amount: '10.00',
      destinationCode: '058',
      destinationNumber: '0123456789',
    });

  function enablePilot(direction = 'GHS_TO_NGN', maxTotal = '10.10') {
    settings.EXCHANGE_PILOT_DIRECTION = direction;
    settings.EXCHANGE_PILOT_MAX_SOURCE_TOTAL = maxTotal;
    settings.WITHDRAWALS_ENABLED = true;
    settings.PAYSTACK_TRANSFER_APPROVAL_ENABLED = true;
  }
  const createWalletOrder = async () =>
    service.create(
      fixture.users.sender.id,
      (await quote()).id,
      '1234',
      'wallet-pilot-test-key',
    );

  it('sends one pilot payout at the inclusive total limit and waits for independent confirmation', async () => {
    enablePilot();
    const order = await createWalletOrder();
    expect(order).toMatchObject({ status: 'READY', autoReleasePending: true });
    await Promise.all([
      settlement.releasePilotOrders(),
      settlement.releasePilotOrders(),
    ]);
    const current = await settlement.release(
      order.id,
      fixture.users.requesterAdmin.id,
      'Release confirmed exchange',
      'manual-pilot-replay',
    );
    expect(current).toMatchObject({
      status: 'PROCESSING',
      autoReleasePending: false,
    });
    expect(
      paystack.request.mock.calls.filter(([, path]) => path === '/transfer'),
    ).toHaveLength(1);
    expect(
      await db.transferAttempt.count({
        where: { transactionId: order.transactionId },
      }),
    ).toBe(1);
    expect(
      await db.auditLog.findMany({
        where: {
          action: 'PROVIDER_EXCHANGE_PILOT_RELEASED',
          targetId: order.id,
        },
      }),
    ).toMatchObject([
      { adminId: null, metadata: { maxTotal: '10.10', sourceCurrency: 'GHS' } },
    ]);
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('989.90');
    const payload = paystack.request.mock.calls.find(
      ([, path]) => path === '/transfer',
    )![2];
    await expect(
      approval.approve({ ...payload, amount: payload.amount + 1 }),
    ).rejects.toThrow();
    await expect(
      approval.approve({ ...payload, recipient: 'RCP_different' }),
    ).rejects.toThrow();
    await expect(approval.approve(payload)).resolves.toEqual({
      approved: true,
    });
    await expect(approval.approve(payload)).resolves.toEqual({
      approved: true,
    });
    verification = {
      reference: current.payoutReference,
      status: 'success',
      currency: 'NGN',
      amount: 100000,
      recipient: {
        details: { account_number: '0123456789', bank_code: '058' },
      },
    };
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
    await settlement.reconcile(current.payoutReference!);
    await settlement.reconcile(current.payoutReference!);
    await expect(approval.approve(payload)).rejects.toThrow();
    expect((await service.get(fixture.users.sender.id, order.id)).status).toBe(
      'SENT',
    );
    expect(
      await db.exchangeTreasuryEntry.count({
        where: { orderId: order.id, kind: 'DESTINATION_PAID' },
      }),
    ).toBe(1);
  });

  it('routes a bank payout through Kora once and reconciles the original recipient across a provider change', async () => {
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
    settings.PAYSTACK_EXCHANGE_USE_CASE_APPROVED = false;
    settings.KORA_EXCHANGE_PAYOUT_MODE = 'REMITTANCE';
    settings.EXCHANGE_PILOT_DIRECTION = 'BOTH';
    settings.EXCHANGE_PILOT_MAX_GHS_TOTAL = '10.10';
    settings.EXCHANGE_PILOT_MAX_NGN_TOTAL = '505';
    expect(await service.banks()).toEqual([{ name: 'Test Bank', code: '058' }]);
    const order = await createWalletOrder();
    expect(order).toMatchObject({
      autoReleasePending: true,
      quote: {
        destinationType: 'BANK',
        total: '10.10',
        targetAmount: '1000.00',
      },
    });
    expect(kora.request).toHaveBeenCalledWith('POST', '/misc/banks/resolve', {
      currency: 'NGN',
      bank: '058',
      account: '0123456789',
    });
    await Promise.all([
      settlement.releasePilotOrders(),
      settlement.releasePilotOrders(),
    ]);
    await settlement.release(
      order.id,
      fixture.users.requesterAdmin.id,
      'Checked the existing payout',
      'admin-replay-same-order',
    );
    const row = await db.providerExchangeOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    const ref = row.payoutReference!;
    const sends = kora.request.mock.calls.filter(
      ([, path]) => path === '/transactions/disburse/remittance',
    );
    expect(sends).toHaveLength(1);
    const payload = sends[0][2];
    expect(payload).toMatchObject({
      reference: ref,
      remittance_data: { sender_name: 'Financial sender' },
      destination: {
        type: 'bank_account',
        currency: 'NGN',
        bank_account: { bank: '058', account: '0123456789' },
      },
    });
    expect(String(payload.destination.amount)).toBe('1000');
    expect(
      await db.transferAttempt.findMany({
        where: { transactionId: order.transactionId },
      }),
    ).toMatchObject([{ provider: 'KORA', providerReference: ref }]);
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'PAYSTACK';
    settings.EXCHANGE_PILOT_DIRECTION = 'OFF';
    await expect(settlement.reconcile(ref, 'PAYSTACK')).resolves.toEqual({
      ignored: true,
    });
    verification = {
      reference: ref,
      amount: 1000,
      currency: 'NGN',
      status: 'success',
    };
    await expect(settlement.reconcile(ref, 'KORA')).rejects.toThrow(
      'destination',
    );
    verification.bank_account = {
      bank_code: '058',
      account_number: '9999999999',
    };
    await expect(settlement.reconcile(ref)).rejects.toThrow('destination');
    expect((await service.get(fixture.users.sender.id, order.id)).status).toBe(
      'PROCESSING',
    );
    verification.bank_account = {
      bank_code: '058',
      account_number: '0123456789',
    };
    verification.destination = {
      bank_account: { bank: '058', account: '9999999999' },
    };
    await expect(settlement.reconcile(ref)).rejects.toThrow('destination');
    delete verification.destination;
    verification.bank_account = {
      bank: '035',
      bank_code: '058',
      account_number: '0123456789',
    };
    await expect(settlement.reconcile(ref)).rejects.toThrow('destination');
    verification.bank_account = {
      bank_code: '058',
      account_number: '0123456789',
    };
    await settlement.reconcile(ref, 'KORA');
    await settlement.reconcile(ref);
    expect((await service.get(fixture.users.sender.id, order.id)).status).toBe(
      'SENT',
    );
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('989.90');
    verification.status = 'reversed';
    await settlement.reconcile(ref);
    await settlement.reconcile(ref);
    expect((await service.get(fixture.users.sender.id, order.id)).status).toBe(
      'REFUNDED',
    );
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('1000.00');
    const alerts = { eventKey: `exchange-paid-after-refund:${order.id}` };
    expect(await db.paymentNotification.count({ where: alerts })).toBe(0);
    verification.status = 'success';
    const checks = await Promise.all([
      settlement.reconcile(ref, 'KORA'),
      settlement.reconcile(ref, 'KORA'),
    ]);
    expect(checks).toEqual([{ needsReview: true }, { needsReview: true }]);
    expect(await db.paymentNotification.findMany({ where: alerts })).toEqual([
      expect.objectContaining({
        orderId: order.id,
        audience: 'ADMIN',
        title: expect.stringContaining(ref),
      }),
    ]);
    expect(
      await db.auditLog.findMany({
        where: {
          targetId: order.id,
          action: 'PROVIDER_EXCHANGE_PAID_AFTER_REFUND',
        },
      }),
    ).toEqual([
      expect.objectContaining({
        reference: ref,
        metadata: expect.objectContaining({
          provider: 'KORA',
          refundAmount: '10.10',
          payoutAmount: '1000.00',
        }),
      }),
    ]);
    expect((await service.get(fixture.users.sender.id, order.id)).status).toBe(
      'REFUNDED',
    );
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('1000.00');
    expect(
      kora.request.mock.calls.filter(
        ([, path]) => path === '/transactions/disburse/remittance',
      ),
    ).toHaveLength(1);
    const sender = fixture.users.sender.id;
    const admin = fixture.users.requesterAdmin.id;
    const attention = await service.listAdmin({ status: 'NEEDS_REVIEW' });
    expect(attention.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: order.id,
          status: 'REFUNDED',
          refundConflictOpen: true,
          reason: 'Wallet exchange pilot',
        }),
      ]),
    );
    expect(attention.counts.NEEDS_REVIEW).toBeGreaterThanOrEqual(1);
    expect(await service.get(sender, order.id)).not.toHaveProperty('reason');
    expect(
      (await service.list(sender)).find((item) => item.id === order.id),
    ).not.toHaveProperty('reason');
    expect(
      (await service.recoverQuote(sender, order.quote.id)).order,
    ).not.toHaveProperty('reason');
    await expect(
      settlement.resolveRefundConflict(
        order.id,
        sender,
        'Customer attempted closure',
      ),
    ).rejects.toThrow();
    const note = 'Matched payout and wallet records with treasury';
    await Promise.all([
      settlement.resolveRefundConflict(order.id, admin, note),
      settlement.resolveRefundConflict(order.id, admin, note),
    ]);
    expect(
      await db.auditLog.count({
        where: {
          action: 'PROVIDER_EXCHANGE_REFUND_CONFLICT_RESOLVED',
          targetId: order.id,
          adminId: admin,
          reason: note,
        },
      }),
    ).toBe(1);
    await expect(settlement.reconcile(ref)).resolves.toEqual({
      needsReview: false,
    });
    expect(
      (await service.listAdmin({ status: 'NEEDS_REVIEW' })).items.map(
        (i) => i.id,
      ),
    ).not.toContain(order.id);
    expect((await walletBalance(db, sender, 'GHS')).toFixed(2)).toBe('1000.00');
    expect(paystack.request).not.toHaveBeenCalled();
  });

  it.each([
    'pilot off',
    'no cedi cap',
    'over cedi cap',
    'insufficient naira',
    'provider changed',
  ])('keeps the Kora bank payout manual for %s', async (scenario) => {
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
    settings.EXCHANGE_PILOT_MAX_NGN_TOTAL = '5000';
    settings.EXCHANGE_PILOT_MAX_SOURCE_TOTAL = '9999';
    settings.EXCHANGE_PILOT_DIRECTION =
      scenario === 'pilot off' ? 'OFF' : 'BOTH';
    settings.EXCHANGE_PILOT_MAX_GHS_TOTAL =
      scenario === 'no cedi cap'
        ? '0'
        : scenario === 'over cedi cap'
          ? '10.09'
          : '10.10';
    const order = await createWalletOrder();
    if (scenario === 'insufficient naira') {
      settings.KORA_NGN_PAYOUT_FEE_BUFFER = '1';
      kora.request.mockResolvedValueOnce({
        GHS: { available_balance: '100000' },
        NGN: { available_balance: '1000' },
      });
    }
    if (scenario === 'provider changed')
      settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'PAYSTACK';
    await settlement.releasePilotOrders();
    expect(await service.get(fixture.users.sender.id, order.id)).toMatchObject({
      status: 'READY',
      autoReleasePending: false,
      payoutReference: null,
    });
    expect(
      kora.request.mock.calls.some(([, path]) => path.includes('/disburse')),
    ).toBe(false);
    expect(paystack.request).not.toHaveBeenCalled();
  });

  it('requires a new bank quote when the payout provider changes before funding', async () => {
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
    const q = await quote();
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'PAYSTACK';
    await expect(
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'changed-provider-before-debit',
      ),
    ).rejects.toThrow('new quote');
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('1000.00');
  });

  it.each(['closed transaction', 'missing wallet reservation'])(
    'blocks manual release with %s',
    async (problem) => {
      settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
      const order = await createWalletOrder();
      if (problem === 'closed transaction')
        await db.transaction.update({
          where: { id: order.transactionId },
          data: { status: 'FAILED' },
        });
      else
        await db.ledgerEntry.updateMany({
          where: {
            transactionId: order.transactionId,
            source: 'EXCHANGE_PROVIDER_RESERVATION',
          },
          data: { reference: 'unrelated-test-reservation' },
        });
      await expect(
        settlement.release(
          order.id,
          fixture.users.requesterAdmin.id,
          'Review the wallet funding',
          'manual-review-funding-key',
        ),
      ).rejects.toThrow('Review the order');
      expect(
        await service.get(fixture.users.sender.id, order.id),
      ).toMatchObject({ status: 'READY', payoutReference: null });
      expect(
        await db.transferAttempt.count({
          where: { transactionId: order.transactionId },
        }),
      ).toBe(0);
      expect(
        kora.request.mock.calls.some(([, path]) => path.includes('/disburse')),
      ).toBe(false);
    },
  );

  it.each([
    ['233241234568', '0004'],
    ['233241234567', '0002'],
    [undefined, undefined],
  ])(
    'requires the resolved Ghana phone and network to match before quoting (%s, %s)',
    async (phone, network) => {
      kora.request
        .mockResolvedValueOnce([{ slug: 'mtn-gh', code: '0004' }])
        .mockResolvedValueOnce({
          account_name: 'Verified Receiver',
          phone_number: phone,
          mobile_money_code: network,
        });
      await expect(
        service.quote(fixture.users.sender.id, {
          sourceCurrency: 'NGN',
          fundingSource: 'WALLET',
          amount: '10',
          destinationCode: 'mtn-gh',
          destinationNumber: '233241234567',
        }),
      ).rejects.toThrow('recipient');
      expect(
        await db.providerExchangeQuote.count({
          where: { userId: fixture.users.sender.id },
        }),
      ).toBe(0);
    },
  );

  it('recovers a funded order by its original key while new exchange creation is paused', async () => {
    const order = await createWalletOrder();
    settings.PAYSTACK_EXCHANGE_USE_CASE_APPROVED = false;
    await expect(
      service.create(
        fixture.users.sender.id,
        order.quote.id,
        '1234',
        'wallet-pilot-test-key',
      ),
    ).resolves.toMatchObject({ id: order.id });
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('989.90');
    await expect(quote()).rejects.toThrow('activation');
  });

  it.each([
    ['min', '11'],
    ['max', '9.99'],
  ])(
    'checks operator %s against the cedi payout before funding',
    async (field, limit) => {
      rateLookup.getRate.mockResolvedValue({
        rate: 0.01,
        markup: 0,
        isStale: false,
      });
      kora.request.mockResolvedValueOnce([
        { slug: 'mtn-gh', code: '0004', [field]: limit },
      ]);
      await expect(
        service.quote(fixture.users.sender.id, {
          sourceCurrency: 'NGN',
          fundingSource: 'WALLET',
          amount: '1000',
          destinationCode: 'mtn-gh',
          destinationNumber: '233241234567',
        }),
      ).rejects.toThrow('mobile network');
      expect(kora.request).toHaveBeenCalledTimes(1);
    },
  );
  it('refuses an unrecognized frozen bank route before contacting either provider', async () => {
    settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
    const order = await createWalletOrder();
    await db.providerExchangeQuote.update({
      where: { id: order.quote.id },
      data: { destinationType: 'UNRECOGNIZED' },
    });
    kora.request.mockClear();
    await expect(
      settlement.release(
        order.id,
        fixture.users.requesterAdmin.id,
        'Release the confirmed exchange',
        'manual-route-review-key',
      ),
    ).rejects.toThrow('destination needs reconciliation');
    expect(paystack.request).not.toHaveBeenCalled();
    expect(kora.request).not.toHaveBeenCalled();
  });

  // Explicit merchant acceptance only. Normal CI uses synthetic provider responses.
  const merchantTest =
    process.env.TRUSTPAY_RUN_KORA_SANDBOX === 'yes' ? it : it.skip;
  merchantTest.each(['GHS', 'NGN'] as const)(
    'Kora merchant sandbox exchanges %s through the real test API',
    async (source) => {
      const key = process.env.KORA_SANDBOX_KEY ?? '';
      if (
        process.env.NODE_ENV !== 'test' ||
        !/^sk_test_[A-Za-z0-9_-]+$/.test(key)
      )
        throw new Error('Only a Test Mode credential is supported');
      const sandboxClient = new KoraClient(
        new HttpService(),
        new ConfigService({ NODE_ENV: 'test', KORA_SECRET_KEY: key }),
        {
          canExecute: async () => true,
          recordSuccess: async () => {},
          recordFailure: async () => {},
        } as never,
      );
      kora.request.mockImplementation(
        sandboxClient.request.bind(sandboxClient),
      );
      settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
      settings.PAYSTACK_EXCHANGE_USE_CASE_APPROVED = false;
      settings.KORA_EXCHANGE_PAYOUT_MODE =
        process.env.KORA_EXCHANGE_PAYOUT_MODE ?? 'REGULAR';
      settings.EXCHANGE_PILOT_DIRECTION = 'BOTH';
      settings.EXCHANGE_PILOT_MAX_GHS_TOTAL = '20.20';
      settings.EXCHANGE_PILOT_MAX_NGN_TOTAL = '505.00';
      const paysNaira = source === 'GHS';
      rateLookup.getRate.mockResolvedValue({
        rate: paysNaira ? 50 : 0.02,
        markup: 0,
        isStale: false,
      });
      const userId = fixture.users.sender.id;
      const q = await service.quote(userId, {
        sourceCurrency: source,
        fundingSource: 'WALLET',
        amount: paysNaira ? '20' : '500',
        destinationCode: paysNaira ? '033' : 'airtel-gh',
        destinationNumber: paysNaira ? '0000000000' : '233242426222',
      });
      const order = await service.create(
        userId,
        q.id,
        '1234',
        'sandbox-exchange-acceptance',
      );
      await settlement.releasePilotOrders();
      const dispatched = await service.get(userId, order.id);
      if (!dispatched.payoutReference)
        throw new Error(
          'No payout was dispatched. Check merchant test access and available payout balance.',
        );
      const ref = dispatched.payoutReference;
      const deadline = Date.now() + 60000;
      for (;;) {
        try {
          await settlement.reconcile(ref, 'KORA');
        } catch {
          /* Query-only recovery for delayed or incomplete provider evidence. */
        }
        const current = await service.get(userId, order.id);
        if (current.status === 'SENT') break;
        if (current.status !== 'PROCESSING' || Date.now() > deadline)
          throw new Error(
            `Test Mode reference ${ref} is ${current.status}. Check the original reference in Kora and verify returned recipient details before live use.`,
          );
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      expect(
        await db.transferAttempt.count({
          where: { transactionId: order.transactionId, provider: 'KORA' },
        }),
      ).toBe(1);
      expect((await walletBalance(db, userId, source)).toFixed(2)).toBe(
        paysNaira ? '979.80' : '495.00',
      );
      expect(paystack.request).not.toHaveBeenCalled();
    },
    180000,
  );

  it('uses the same claim for a concurrent manual release and the pilot worker', async () => {
    enablePilot();
    const order = await createWalletOrder();
    await Promise.all([
      settlement.releasePilotOrders(),
      settlement.release(
        order.id,
        fixture.users.requesterAdmin.id,
        'Release confirmed exchange',
        'manual-pilot-race-key',
      ),
    ]);
    expect(
      paystack.request.mock.calls.filter(([, path]) => path === '/transfer'),
    ).toHaveLength(1);
    expect(
      await db.transferAttempt.count({
        where: { transactionId: order.transactionId },
      }),
    ).toBe(1);
  });

  it.each([
    ['OFF', '10.10'],
    ['GHS_TO_NGN', '0'],
    ['NGN_TO_GHS', '10.10'],
    ['GHS_TO_NGN', '10.09'],
  ])(
    'keeps orders created with %s and cap %s manual even after a wider pilot opens',
    async (direction, cap) => {
      enablePilot(direction, cap);
      const order = await createWalletOrder();
      expect(order.autoReleasePending).toBe(false);
      enablePilot();
      await settlement.releasePilotOrders();
      expect(
        (await service.get(fixture.users.sender.id, order.id)).status,
      ).toBe('READY');
      expect(
        paystack.request.mock.calls.some(([, path]) => path === '/balance'),
      ).toBe(false);
    },
  );

  it.each([
    'paused',
    'lowered cap',
    'expired quote',
    'suspended customer',
    'PIN reset hold',
    'provider approval withdrawn',
    'transfers disabled',
    'callback disabled',
    'insufficient payout fee',
    'mismatched bank recipient',
    'closed funding transaction',
  ])(
    'returns a reserved pilot order to admin review after %s without a second debit',
    async (change) => {
      enablePilot();
      const order = await createWalletOrder();
      const userId = fixture.users.sender.id;
      if (change === 'paused') settings.EXCHANGE_PILOT_DIRECTION = 'OFF';
      if (change === 'closed funding transaction')
        await db.transaction.update({
          where: { id: order.transactionId },
          data: { status: 'FAILED' },
        });
      if (change === 'lowered cap')
        settings.EXCHANGE_PILOT_MAX_SOURCE_TOTAL = '10.09';
      if (change === 'expired quote')
        await db.providerExchangeQuote.update({
          where: { id: order.quote.id },
          data: { expiresAt: new Date(0) },
        });
      if (change === 'suspended customer')
        await db.user.update({
          where: { id: userId },
          data: { isSuspended: true },
        });
      if (change === 'PIN reset hold')
        await db.transactionPinCredential.create({
          data: {
            userId,
            salt: 'test',
            hash: 'test',
            iterations: 1,
            resetHoldUntil: new Date(Date.now() + 60_000),
          },
        });
      if (change === 'provider approval withdrawn')
        settings.PAYSTACK_EXCHANGE_USE_CASE_APPROVED = false;
      if (change === 'transfers disabled') settings.WITHDRAWALS_ENABLED = false;
      if (change === 'callback disabled')
        settings.PAYSTACK_TRANSFER_APPROVAL_ENABLED = false;
      if (change === 'insufficient payout fee')
        paystack.request.mockResolvedValueOnce([
          { currency: 'NGN', balance: '100999' },
        ]);
      if (change === 'mismatched bank recipient')
        paystack.request
          .mockResolvedValueOnce([{ currency: 'NGN', balance: '101000' }])
          .mockResolvedValueOnce({
            recipient_code: 'RCP_synthetic',
            currency: 'NGN',
            details: { account_number: '9999999999', bank_code: '058' },
          });
      await settlement.releasePilotOrders();
      await settlement.releasePilotOrders();
      expect(await service.get(userId, order.id)).toMatchObject({
        status: 'READY',
        autoReleasePending: false,
        payoutReference: null,
      });
      expect(
        await db.auditLog.count({
          where: {
            action: 'PROVIDER_EXCHANGE_PILOT_DEFERRED',
            targetId: order.id,
          },
        }),
      ).toBe(1);
      expect((await walletBalance(db, userId, 'GHS')).toFixed(2)).toBe(
        '989.90',
      );
      expect(
        await db.transferAttempt.count({
          where: { transactionId: order.transactionId },
        }),
      ).toBe(0);
      expect(
        paystack.request.mock.calls.some(([, path]) => path === '/transfer'),
      ).toBe(false);
    },
  );
  it('checks frozen provider terms inside the reservation transaction', async () => {
    const q = await quote();
    rateLookup.assertQuoteSafe.mockRejectedValueOnce(
      new Error('Quote price changed'),
    );
    await expect(
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'frozen-pair-attempt-12345',
      ),
    ).rejects.toThrow('Quote price changed');
    expect(
      await db.providerExchangeOrder.count({ where: { quoteId: q.id } }),
    ).toBe(0);
    expect(rateLookup.assertQuoteSafe).toHaveBeenCalled();
  });

  it('rejects an old upward-rounded provider target before reservation', async () => {
    const q = await quote();
    await db.providerExchangeQuote.update({
      where: { id: q.id },
      data: {
        amount: '0.51',
        rate: '0.01',
        targetAmount: '0.01',
        total: '0.51',
        fee: '0',
      },
    });
    await expect(
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'rounded-target-attempt-12345',
      ),
    ).rejects.toThrow('new quote');
    expect(
      await db.providerExchangeOrder.count({ where: { quoteId: q.id } }),
    ).toBe(0);
  });

  it('blocks a previously issued provider quote when the live rate pair becomes unsafe', async () => {
    const q = await quote();
    const before = await db.transaction.count({
      where: { userId: fixture.users.sender.id },
    });
    rateLookup.getRate.mockRejectedValue(
      new Error('Exchange pricing is being updated'),
    );
    await expect(
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'unsafe-pair-attempt-12345',
      ),
    ).rejects.toThrow('pricing');
    expect(
      await db.providerExchangeOrder.count({ where: { quoteId: q.id } }),
    ).toBe(0);
    expect(
      await db.transaction.count({
        where: { userId: fixture.users.sender.id },
      }),
    ).toBe(before);
  });

  it('freezes terms and debits once across concurrent same-key attempts', async () => {
    const q = await quote();
    const results = await Promise.allSettled([
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'synthetic-exchange-key',
      ),
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'synthetic-exchange-key',
      ),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const order = await service.create(
      fixture.users.sender.id,
      q.id,
      '1234',
      'synthetic-exchange-key',
    );
    expect(order.quote.targetAmount).toBe('1000.00');
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('989.90');
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'NGN')).toFixed(2),
    ).toBe('1000.00');
    expect(
      await db.paymentNotification.count({ where: { orderId: order.id } }),
    ).toBe(1);
    expect(
      (
        await db.transaction.findUniqueOrThrow({
          where: { id: order.transactionId },
        })
      ).status,
    ).toBe('PENDING');
    await expect(
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'different-exchange-key',
      ),
    ).rejects.toThrow();
  });
  it('rolls back the order and obligation when the source balance is insufficient', async () => {
    const q = await service.quote(fixture.users.sender.id, {
      sourceCurrency: 'GHS',
      fundingSource: 'WALLET',
      amount: '1001.00',
      destinationCode: '058',
      destinationNumber: '0123456789',
    });
    await expect(
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'synthetic-exchange-key',
      ),
    ).rejects.toThrow('Insufficient');
    expect(
      await db.providerExchangeOrder.count({
        where: { userId: fixture.users.sender.id },
      }),
    ).toBe(0);
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('1000.00');
  });
  it('reserves one outgoing attempt across two admins and stays pending after dispatch', async () => {
    const order = await service.create(
      fixture.users.sender.id,
      (await quote()).id,
      '1234',
      'synthetic-exchange-key',
    );
    await Promise.allSettled([
      settlement.release(
        order.id,
        fixture.users.requesterAdmin.id,
        'Verified source funds; send payout',
        'synthetic-release-key',
      ),
      settlement.release(
        order.id,
        fixture.users.approverAdminA.id,
        'Verified source funds; send payout',
        'another-release-key',
      ),
    ]);
    expect(
      paystack.request.mock.calls.filter(([, path]) => path === '/transfer'),
    ).toHaveLength(1);
    expect(
      (
        await db.transaction.findUniqueOrThrow({
          where: { id: order.transactionId },
        })
      ).status,
    ).toBe('PENDING');
    expect(
      await db.transferAttempt.count({
        where: { transactionId: order.transactionId },
      }),
    ).toBe(1);
  });
  it('keeps a pilot dispatch with a lost reply reserved, then compensates a verified failure exactly once', async () => {
    enablePilot();
    const order = await service.create(
      fixture.users.sender.id,
      (await quote()).id,
      '1234',
      'synthetic-exchange-key',
    );
    paystack.request
      .mockResolvedValueOnce([{ currency: 'NGN', balance: '101000' }])
      .mockResolvedValueOnce({
        recipient_code: 'RCP_synthetic',
        currency: 'NGN',
        details: { account_number: '0123456789', bank_code: '058' },
      })
      .mockRejectedValueOnce(new Error('lost transfer reply'));
    await settlement.releasePilotOrders();
    await settlement.releasePilotOrders();
    expect(
      paystack.request.mock.calls.filter(([, path]) => path === '/transfer'),
    ).toHaveLength(1);
    const row = await db.providerExchangeOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    await expect(settlement.reconcile(row.payoutReference!)).rejects.toThrow();
    expect(row.status).toBe('PROCESSING');
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('989.90');
    verification = {
      reference: row.payoutReference,
      status: 'failed',
      currency: 'NGN',
      amount: 100000,
      recipient: {
        details: { account_number: '0123456789', bank_code: '058' },
      },
    };
    await settlement.reconcile(row.payoutReference!);
    await settlement.reconcile(row.payoutReference!);
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('1000.00');
  });
  it('rejects a wrong-recipient success and does not let stale failure overwrite success', async () => {
    const order = await service.create(
      fixture.users.sender.id,
      (await quote()).id,
      '1234',
      'synthetic-exchange-key',
    );
    await settlement.release(
      order.id,
      fixture.users.requesterAdmin.id,
      'Verified source funds; send payout',
      'synthetic-release-key',
    );
    const row = await db.providerExchangeOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    verification = {
      reference: row.payoutReference,
      status: 'success',
      currency: 'NGN',
      amount: 100000,
      recipient: {
        details: { account_number: '9999999999', bank_code: '058' },
      },
    };
    await expect(settlement.reconcile(row.payoutReference!)).rejects.toThrow();
    (
      verification.recipient as { details: { account_number: string } }
    ).details.account_number = '0123456789';
    await settlement.reconcile(row.payoutReference!);
    verification.status = 'failed';
    await settlement.reconcile(row.payoutReference!);
    expect(
      (
        await db.providerExchangeOrder.findUniqueOrThrow({
          where: { id: order.id },
        })
      ).status,
    ).toBe('SENT');
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('989.90');
  });
  it('uses only GHS for ordinary MoMo cash-out and replays without another debit', async () => {
    const input = {
      amount: '20.00',
      mobileNumber: '233241234567',
      operator: 'mtn-gh',
      transactionPin: '1234',
    };
    const first = await withdrawals.create(
      fixture.users.sender.id,
      input,
      'synthetic-ghs-withdrawal',
    );
    const replay = await withdrawals.create(
      fixture.users.sender.id,
      input,
      'synthetic-ghs-withdrawal',
    );
    expect(replay.reference).toBe(first.reference);
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('980.00');
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'NGN')).toFixed(2),
    ).toBe('1000.00');
    expect(
      kora.request.mock.calls.filter(
        ([, path]) => path === '/transactions/disburse',
      ),
    ).toHaveLength(1);
    verification = {
      reference: first.reference,
      status: 'failed',
      amount: '20.00',
      currency: 'GHS',
      mobile_money: {
        mobile_number: input.mobileNumber,
        operator: input.operator,
      },
    };
    await withdrawals.reconcile(first.reference);
    await withdrawals.reconcile(first.reference);
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('1000.00');
  });
  it('funds a direct external MoMo order once without crediting its wallet', async () => {
    enablePilot();
    const q = await service.quote(fixture.users.sender.id, {
      sourceCurrency: 'GHS',
      fundingSource: 'EXTERNAL',
      amount: '10.00',
      destinationCode: '058',
      destinationNumber: '0123456789',
    });
    const order = await service.create(
      fixture.users.sender.id,
      q.id,
      '1234',
      'synthetic-external-order',
    );
    const providerReference = `KPY-${order.id}`;
    kora.request.mockImplementation(
      async (method: string, path: string, body: Record<string, unknown>) => {
        if (method === 'POST' && path === '/charges/mobile-money')
          return {
            currency: 'GHS',
            amount: '10.00',
            payment_reference: body.reference,
            transaction_reference: providerReference,
            auth_model: 'STK_PROMPT',
          };
        return {
          reference: providerReference,
          currency: 'GHS',
          amount: '10.00',
          amount_paid: '10.00',
          fee: '0.10',
          status: 'success',
        };
      },
    );
    const collections = new KoraCollectionsService(
      db as never,
      kora as never,
      new LedgerService(db as never),
      { get: () => ({ momoCollections: true, exchange: true }) } as never,
      config,
    );
    await collections.createMomoIntent(
      fixture.users.sender.id,
      order.id,
      { mobileNumber: '233241234567' },
      'synthetic-momo-intent',
    );
    await collections.confirmCharge(providerReference);
    await collections.confirmCharge(providerReference);
    await settlement.releasePilotOrders();
    expect(order.autoReleasePending).toBe(false);
    expect(
      paystack.request.mock.calls.some(([, path]) => path === '/transfer'),
    ).toBe(false);
    expect(
      (
        await db.providerExchangeOrder.findUniqueOrThrow({
          where: { id: order.id },
        })
      ).status,
    ).toBe('READY');
    expect(
      (await walletBalance(db, fixture.users.sender.id, 'GHS')).toFixed(2),
    ).toBe('1000.00');
    expect(
      await db.paymentNotification.count({ where: { orderId: order.id } }),
    ).toBe(1);
    const matchingAllocation =
      await db.exchangeDepositAllocation.findUniqueOrThrow({
        where: { settlementId: `kora-order:${order.id}` },
      });
    await db.exchangeDepositAllocation.update({
      where: { reference: matchingAllocation.reference },
      data: { amount: '9.99' },
    });
    const send = () =>
      settlement.release(
        order.id,
        fixture.users.requesterAdmin.id,
        'Release the confirmed MoMo payment',
        'external-release-confirmed',
      );
    await expect(send()).rejects.toThrow('funding needs reconciliation');
    expect(
      await db.transferAttempt.count({
        where: { transactionId: order.transactionId },
      }),
    ).toBe(0);
    await db.exchangeDepositAllocation.update({
      where: { reference: matchingAllocation.reference },
      data: { amount: matchingAllocation.amount },
    });
    expect(await send()).toMatchObject({ status: 'PROCESSING' });
  });
  it('does not accept another owner or an expired quote', async () => {
    const q = await quote();
    await expect(
      service.create(
        fixture.users.recipientA.id,
        q.id,
        '1234',
        'synthetic-other-owner',
      ),
    ).rejects.toThrow('not found');
    await db.providerExchangeQuote.update({
      where: { id: q.id },
      data: { expiresAt: new Date(0) },
    });
    await expect(
      service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'synthetic-expired-quote',
      ),
    ).rejects.toThrow('expired');
    expect(
      await db.providerExchangeOrder.count({
        where: { userId: fixture.users.sender.id },
      }),
    ).toBe(0);
  });
  it.each(['manual', 'pilot'] as const)(
    'sends one naira-to-cedis exchange through Kora with %s release',
    async (mode) => {
      settings.EXCHANGE_NGN_PAYOUT_PROVIDER = 'KORA';
      settings.PAYSTACK_EXCHANGE_USE_CASE_APPROVED = false;
      if (mode === 'pilot') {
        settings.EXCHANGE_PILOT_DIRECTION = 'BOTH';
        settings.EXCHANGE_PILOT_MAX_NGN_TOTAL = '505.00';
        settings.EXCHANGE_PILOT_MAX_GHS_TOTAL = '10.10';
      }
      rateLookup.getRate.mockResolvedValue({
        rate: 0.01,
        markup: 0,
        isStale: false,
      });
      const sender = fixture.users.sender.id;
      const startingBalance = await walletBalance(db, sender, 'NGN');
      const q = await service.quote(fixture.users.sender.id, {
        sourceCurrency: 'NGN',
        fundingSource: 'WALLET',
        amount: '500.00',
        destinationCode: 'mtn-gh',
        destinationNumber: '233241234567',
      });
      const order = await service.create(
        fixture.users.sender.id,
        q.id,
        '1234',
        'synthetic-reverse-order',
      );
      expect(q).toMatchObject({
        total: '505.00',
        fee: '5.00',
        targetAmount: '5.00',
      });
      expect(order.autoReleasePending).toBe(mode === 'pilot');
      await settlement.releasePilotOrders();
      if (mode === 'manual') {
        expect(
          await db.providerExchangeOrder.findUniqueOrThrow({
            where: { id: order.id },
          }),
        ).toMatchObject({ status: 'READY', payoutReference: null });
        expect(
          kora.request.mock.calls.filter(
            ([, path]) => path === '/transactions/disburse',
          ),
        ).toHaveLength(0);
        await settlement.release(
          order.id,
          fixture.users.requesterAdmin.id,
          'Release funded test exchange',
          'test-manual-release',
        );
      }
      const record = await db.providerExchangeOrder.findUniqueOrThrow({
        where: { id: order.id },
      });
      expect(
        kora.request.mock.calls.filter(
          ([, path]) => path === '/transactions/disburse',
        ),
      ).toHaveLength(1);
      expect(
        paystack.request.mock.calls.filter(([, path]) => path === '/transfer'),
      ).toHaveLength(0);
      verification = {
        reference: record.payoutReference,
        currency: 'GHS',
        amount: q.targetAmount,
        status: 'success',
        mobile_money: { mobile_number: '233241234567', operator: 'mtn-gh' },
      };
      verification.destination = {
        mobile_money: { operator: 'mtn-gh', mobile_number: '233241234567' },
      };
      verification.mobile_money = {
        operator: 'mtn-gh',
        mobile_number: '233241234568',
      };
      await expect(
        settlement.reconcile(record.payoutReference!),
      ).rejects.toThrow('destination');
      delete verification.mobile_money;
      await settlement.reconcile(record.payoutReference!);
      expect(
        (
          await db.providerExchangeOrder.findUniqueOrThrow({
            where: { id: order.id },
          })
        ).status,
      ).toBe('SENT');
      expect(
        startingBalance
          .minus(await walletBalance(db, sender, 'NGN'))
          .toFixed(2),
      ).toBe('505.00');
    },
  );
});
