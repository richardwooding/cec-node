// Loads the package against the test build of the native binding
// (`npm run build:native:test`, feature `test-helpers`), which adds a
// MockBus transport and, on Linux, a vivid TV emulator. The published
// binding has neither: the test build is selected with napi-rs's
// NAPI_RS_NATIVE_LIBRARY_PATH override, so the package needs no test seam.
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('../build/test/', import.meta.url))
const tag = `.${process.platform}-${process.arch}`
const file = readdirSync(dir).find((f) => f.endsWith('.node') && f.includes(tag))
if (!file) throw new Error(`no test binding in ${dir}: run npm run build:native:test`)
export const nativePath = dir + file
process.env.NAPI_RS_NATIVE_LIBRARY_PATH = nativePath

export interface MockBus {
  readonly path: string
  readonly osdName: string | null
  deliver(frame: number[]): void
  setState(phys: number, logical: number): void
  fail(): void
  transmitted(): number[][]
  clearTransmitted(): void
  /** The vendor IDs the device asked the transport to claim, in order. */
  vendorIdCalls(): number[]
  /** Makes the transport's set_vendor_id fail (EBUSY) while true. */
  setVendorIdFails(fail: boolean): void
}

export interface VividTv {
  transmit(frame: number[]): Promise<boolean>
  recv(timeoutMs: number): Promise<number[] | null>
  close(): void
}

export interface TestBinding {
  MockBus: new () => MockBus
  /** Every named key, in code order, from cec-playback's `Key::ALL`. */
  keyNames(): { name: string; code: number }[]
  /** cec-playback's vendor ID constants, by name. */
  vendorIds(): Record<string, number>
  VividTv?: { open(path: string, audioSystem?: boolean, vendorId?: number): Promise<VividTv> }
  vividSetControl?: (video: string, id: number, value: number) => void
  vividClearLogAddrs?: (path: string) => void
  vividLogAddrMask?: (path: string) => number
  vividLogAddrs?: (path: string) => { vendorId: number; numLogAddrs: number; logAddr: number }
  vividRestorePlayback?: (path: string, osdName: string) => void
}

export const testBinding = createRequire(import.meta.url)(nativePath) as TestBinding

export const cec = await import('../dist/index.mjs')
export type CecDevice = import('../dist/index.mjs').CecDevice
export type VolumeTarget = import('../dist/index.mjs').VolumeTarget

// Opcodes and addresses used in the tests.
export const Op = {
  FeatureAbort: 0x00,
  ImageViewOn: 0x04,
  Standby: 0x36,
  SetSystemAudioMode: 0x72,
  GiveSystemAudioModeStatus: 0x7d,
  SystemAudioModeStatus: 0x7e,
  UserControlPressed: 0x44,
  UserControlReleased: 0x45,
  GiveOsdName: 0x46,
  SetOsdName: 0x47,
  RoutingChange: 0x80,
  ActiveSource: 0x82,
  GivePhysicalAddr: 0x83,
  ReportPhysicalAddr: 0x84,
  RequestActiveSource: 0x85,
  SetStreamPath: 0x86,
  MenuRequest: 0x8d,
  MenuStatus: 0x8e,
  GiveDevicePowerStatus: 0x8f,
  ReportPowerStatus: 0x90,
  DeviceVendorId: 0x87,
  VendorCommand: 0x89,
  VendorRemoteButtonDown: 0x8a,
  VendorRemoteButtonUp: 0x8b,
  GiveDeviceVendorId: 0x8c,
  VendorCommandWithId: 0xa0,
} as const

export const TV = 0
export const PLAYBACK = 4
export const AUDIO_SYSTEM = 5
export const BROADCAST = 15

export function frame(from: number, to: number, op: number, ...operands: number[]): number[] {
  return [(from << 4) | to, op, ...operands]
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Polls `cond` until it is truthy or `ms` pass. */
export async function waitFor<T>(cond: () => T, ms = 2000, what = 'condition'): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = cond()
    if (v) return v as NonNullable<T>
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(5)
  }
}

/** Records every event a device emits, in order. */
export class Recorder {
  readonly events: Array<{ name: string; arg?: unknown }> = []
  constructor(device: CecDevice) {
    for (const name of ['key', 'activeSource', 'inactiveSource', 'standby', 'connected', 'disconnected', 'error', 'close']) {
      device.on(name as 'standby', (arg?: unknown) => {
        this.events.push(arg === undefined ? { name } : { name, arg })
      })
    }
  }
  names(): string[] {
    return this.events.map((e) => e.name)
  }
  /** Waits for the n-th (1-based) event overall. */
  async waitCount(n: number, ms = 2000): Promise<void> {
    await waitFor(() => this.events.length >= n, ms, `${n} events (have ${JSON.stringify(this.names())})`)
  }
  /** Waits until an event named `name` has been recorded, and returns it. */
  async waitFor(name: string, ms = 2000): Promise<{ name: string; arg?: unknown }> {
    return waitFor(() => this.events.find((e) => e.name === name), ms, `${name} (have ${JSON.stringify(this.names())})`)
  }
  clear(): void {
    this.events.length = 0
  }
}
