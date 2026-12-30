// Checks that the package loads its release native binding (no test
// override) and that the Rust code runs: on Linux, opening a missing node
// fails with ENOENT from the kernel; on macOS, the binding reports
// "unsupported" itself (rather than failing to load). Used by CI and the
// publish workflow on every platform binary.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH
const require = createRequire(import.meta.url)
const native = require('../native/index.js')
assert.equal(typeof native.NativeDevice, 'function', 'native binding has no NativeDevice')
assert.equal(native.MockBus, undefined, 'release binding contains test helpers')
assert.equal(native.VividTv, undefined, 'release binding contains test helpers')

const { CecDevice, CecError } = await import('../dist/index.mjs')
const err = await CecDevice.open({ path: '/dev/cec-smoke-test-missing' }).catch((e) => e)
assert.ok(err instanceof CecError, `expected a CecError, got ${err}`)
if (process.platform === 'linux') {
  assert.equal(err.code, 'ERR_CEC_IO')
  assert.equal(err.systemCode, 'ENOENT')
} else {
  assert.equal(err.code, 'ERR_CEC_UNSUPPORTED')
  assert.equal(err.cause, undefined, 'unsupported came from a load failure, not the binding')
}
console.log(`smoke: ${process.platform}-${process.arch} node ${process.version}: ${err.code}: ${err.message}`)
