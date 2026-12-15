// Service regression checks: no database or external services are contacted.
require('reflect-metadata');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const cache = new Map();
function load(file) {
  const filename = path.resolve(root, file);
  if (cache.has(filename)) return cache.get(filename);
  const mod = { exports: {} };
  cache.set(filename, mod.exports);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true },
  }).outputText;
  const localRequire = request => {
    if (!request.startsWith('.') && !request.startsWith('src/')) return require(request);
    const target = request.startsWith('src/') ? path.join(root, request + '.ts')
      : path.resolve(path.dirname(filename), request.replace(/\.js$/, '.ts'));
    if (target.includes(path.sep + 'infrastructure' + path.sep)
      || /(?:recommendation|notification)\.service\.ts$/.test(target)) {
      return new Proxy({}, { get: (_, key) => key === '__esModule' ? false : class {} });
    }
    return load(target);
  };
  new Function('require', 'module', 'exports', source)(localRequire, mod, mod.exports);
  cache.set(filename, mod.exports);
  return mod.exports;
}

async function main() {
  const { assertCheckInDate } = load('src/modules/appointments/helpers/check-in-date.ts');
  const { AppointmentsService } = load('src/modules/appointments/appointments.service.ts');
  const appointment = { scheduleSlot: { schedule: { workDate: new Date('2026-12-14T00:00:00Z') } } };
  for (const instant of ['2026-12-13T17:00:00Z', '2026-12-14T03:00:00Z', '2026-12-14T16:59:59.999Z']) {
    assert.doesNotThrow(() => assertCheckInDate(appointment, new Date(instant)));
  }
  for (const instant of ['2026-12-13T16:59:59.999Z', '2026-12-14T17:00:00Z']) {
    assert.throws(() => assertCheckInDate(appointment, new Date(instant)), /đúng ngày khám/);
  }
  assert.throws(() => assertCheckInDate({}, new Date()), /ngày khám hợp lệ/);
  assert.throws(() => assertCheckInDate({ receptionSlot: { date: new Date('invalid') } }), /ngày khám hợp lệ/);
  const todayMs = Date.parse(new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10));
  let cases = 0;
  for (const kind of ['doctor', 'package']) for (const offset of [-1, 0, 1]) {
    let writes = 0;
    const reachedWrite = new Error('Guard passed; stopping before persistence');
    const date = new Date(todayMs + offset * 86400000);
    const row = {
      id: 'test-appointment', status: 'CONFIRMED', queueNumber: 1,
      scheduleSlotId: kind === 'doctor' ? 1 : null, receptionSlotId: kind === 'package' ? 1 : null,
      scheduleSlot: kind === 'doctor' ? { schedule: { workDate: date, branchId: 1 } } : null,
      receptionSlot: kind === 'package' ? { date, receptionSchedule: { branchId: 1 } } : null,
    };
    const prisma = {
      user: { findUnique: async () => ({ id: 'receptionist', role: 'RECEPTIONIST', branchId: 1 }) },
      appointment: { findUnique: async () => row },
      $transaction: async execute => execute({ appointment: { updateMany: async () => { writes++; throw reachedWrite; } } }),
    };
    const service = new AppointmentsService(prisma, {}, {}, {});
    if (offset === 0) {
      await assert.rejects(() => service.updateStatus('receptionist', row.id, { status: 'CHECKED_IN' }), error => error === reachedWrite);
      assert.equal(writes, 1);
    } else {
      await assert.rejects(() => service.updateStatus('receptionist', row.id, { status: 'CHECKED_IN' }), error => error.getStatus?.() === 400 && /đúng ngày khám/.test(error.message));
      assert.equal(writes, 0, 'Rejected check-in must not change records');
    }
    cases++;
  }
  console.log(`PASS: ${cases} service scenarios (doctor/package, yesterday/today/tomorrow), UTC+7 midnight boundaries, missing/invalid dates.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
