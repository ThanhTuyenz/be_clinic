const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function loadService(file, overrides = {}) {
  const filename = path.join(__dirname, '../src/modules/payments', file);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      experimentalDecorators: true,
    },
  }).outputText;
  const context = { exports: {}, require: name => {
    if (name in overrides) return overrides[name];
    if (name.startsWith('.')) return {};
    return require(name);
  } };
  vm.runInNewContext(output, context, { filename });
  return context.exports;
}

const { RefundApprovalService } = loadService('refund-approval.service.ts', {
  '../../common/utils/staff.utils.js': {
    getStaffUser: async () => ({ id: 'manager', role: 'BRANCH_MANAGER', branchId: 1 }),
  },
  '../appointments/helpers/appointment-branch.helper.js': {
    APPOINTMENT_BRANCH_SELECT: {}, appointmentBranchId: () => 1,
  },
  '../appointments/helpers/appointment-mutation.helper.js': {
    appointmentTransaction: (db, callback) => callback(db),
  },
});

for (const rate of [80, 95, 100]) {
  test(`refund ${rate}% completes under the policy without changing retained amounts`, async () => {
    let invoiceUpdate;
    let paymentUpdate;
    const db = {
      appointment: { findUnique: async () => ({ id: 'a', status: 'CANCELLED', bookingOrderId: 'order' }) },
      invoice: {
        findFirst: async () => ({ id: 'invoice', totalAmount: 1000000 }),
        update: async args => { invoiceUpdate = args.data; },
      },
      $queryRaw: async () => [],
      paymentTransaction: {
        findFirst: async () => ({ id: 'payment', status: 'REFUND_REQUIRED', rawPayload: {
          appointmentRefunds: { a: {
            approvalStatus: 'APPROVED', paidAmount: 1000000,
            refundRate: rate, refundAmount: rate * 10000, retainedAmount: (100 - rate) * 10000,
          } },
        } }),
        update: async args => { paymentUpdate = args.data; },
      },
      outboxEvent: { create: async () => ({}) },
    };
    const result = await new RefundApprovalService(db).complete('manager', 'a');
    assert.equal(invoiceUpdate.status, 'REFUNDED');
    assert.equal(paymentUpdate.status, 'REFUNDED');
    assert.equal(result.refund.approvalStatus, 'COMPLETED');
    assert.equal(result.refund.refundAmount, rate * 10000);
    assert.equal(result.refund.retainedAmount, (100 - rate) * 10000);
  });
}

test('invoice is not marked refunded while another recorded transfer is pending', async () => {
  let invoiceUpdated = false;
  let paymentUpdate;
  const db = {
    appointment: { findUnique: async () => ({ id: 'a', status: 'CANCELLED', bookingOrderId: 'order' }) },
    invoice: {
      findFirst: async () => ({ id: 'invoice' }),
      update: async () => { invoiceUpdated = true; },
    },
    $queryRaw: async () => [],
    paymentTransaction: {
      findFirst: async () => ({ id: 'payment', status: 'REFUND_REQUIRED', rawPayload: {
        appointmentRefunds: {
          a: { approvalStatus: 'APPROVED', refundAmount: 80000 },
          b: { approvalStatus: 'APPROVED', refundAmount: 80000 },
        },
      } }),
      update: async args => { paymentUpdate = args.data; },
    },
    outboxEvent: { create: async () => ({}) },
  };
  await new RefundApprovalService(db).complete('manager', 'a');
  assert.equal(invoiceUpdated, false);
  assert.equal(paymentUpdate.status, undefined);
});

const { PaymentSettlementService } = loadService('payment-settlement.service.ts');
test('a late successful payment preserves an invoice already refunded under the policy', async () => {
  let invoiceUpdated = false;
  let paymentUpdate;
  const db = {
    paymentTransaction: {
      findUnique: async () => ({ id: 'late', invoiceId: 'invoice', status: 'PENDING', invoice: {
        status: 'REFUNDED', bookingOrderId: 'order',
        bookingOrder: { id: 'order', appointments: [{ id: 'a', status: 'CANCELLED' }] },
      } }),
      update: async args => { paymentUpdate = args.data; },
    },
    invoice: { update: async () => { invoiceUpdated = true; } },
    outboxEvent: { create: async () => ({}) },
  };
  await new PaymentSettlementService(db, {}).settlePayment(db, 'provider', {
    paymentId: 'late', status: 'SUCCESS', providerTransactionId: 'late-tx', payload: {},
  }, []);
  assert.equal(invoiceUpdated, false);
  assert.equal(paymentUpdate.status, 'REFUND_REQUIRED');
});
