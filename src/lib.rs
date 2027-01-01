//! Node.js bindings for the [`cec-playback`](https://crates.io/crates/cec-playback)
//! crate.
//!
//! This is the native half of the npm package. It exposes one class,
//! [`NativeDevice`], which the TypeScript wrapper (`lib/index.ts`) turns
//! into the public `CecDevice` EventEmitter, and [`read_phys_addr`],
//! behind the public `readPhysAddr`. Nothing here is public API.
//!
//! Threading: [`NativeDevice::open`] opens the adapter on the calling (JS)
//! thread (an `open(2)` and a few non-blocking ioctls), then runs
//! [`Device::run`] on a dedicated thread. Events reach JS through a
//! [`ThreadsafeFunction`] called in non-blocking mode on an unbounded
//! queue, so the device thread never waits for JS. [`NativeDevice::close`]
//! stops it with the crate's [`StopToken`]: the thread returns within
//! `POLL_INTERVAL` (250 ms), drops the adapter (closing the file
//! descriptor) and sends a final `closed` event, after any `error` event.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use cec_playback::{
    Device, Error as CecError, Event, EventSink, LogicalAddr, Options, PhysAddr, State, StopToken,
    VolumeTarget,
};
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

mod transport;
use transport::AnyTransport;

#[cfg(feature = "test-helpers")]
mod mock;
#[cfg(all(feature = "test-helpers", target_os = "linux"))]
mod vivid_tv;

/// A named remote-control key.
#[cfg(feature = "test-helpers")]
#[napi(object)]
pub struct NativeKey {
    /// The name from the CEC specification (`Key::name`), e.g. `RootMenu`.
    pub name: String,
    /// The UI command code.
    pub code: u32,
}

/// Every named key, in code order, from cec-playback's `Key::ALL`.
/// `scripts/gen-keys.mjs` generates `lib/keys.ts` from it, so the
/// TypeScript table cannot drift from the crate's. Test builds only: the
/// published package uses the generated table.
#[cfg(feature = "test-helpers")]
#[napi]
pub fn key_names() -> Vec<NativeKey> {
    cec_playback::Key::ALL
        .iter()
        .filter_map(|k| {
            Some(NativeKey {
                name: k.name()?.to_owned(),
                code: u32::from(k.code()),
            })
        })
        .collect()
}

/// The crate's vendor ID constants, by name (`VENDOR_LG`…). The
/// TypeScript wrapper defines them itself, so that importing them never
/// loads the binding; the unit tests compare the two. Test builds only.
#[cfg(feature = "test-helpers")]
#[napi]
pub fn vendor_ids() -> std::collections::HashMap<String, u32> {
    [
        ("VENDOR_SAMSUNG", cec_playback::VENDOR_SAMSUNG),
        ("VENDOR_TOSHIBA", cec_playback::VENDOR_TOSHIBA),
        ("VENDOR_PHILIPS", cec_playback::VENDOR_PHILIPS),
        ("VENDOR_LG", cec_playback::VENDOR_LG),
        ("VENDOR_PANASONIC", cec_playback::VENDOR_PANASONIC),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect()
}

/// An event, or an end-of-run notice, from the device thread.
#[napi(object)]
pub struct NativeEvent {
    /// `key`, `activeSource`, `inactiveSource`, `standby`, `connected`,
    /// `disconnected`, `error` or `closed`.
    pub kind: String,
    /// For `key`: the key's name; absent for codes without one.
    pub key: Option<String>,
    /// For `key`: the UI command code.
    pub code: Option<u32>,
    /// For `key`: press (true) or release (false).
    pub pressed: Option<bool>,
    /// For `error`.
    pub error: Option<NativeError>,
}

impl NativeEvent {
    fn plain(kind: &str) -> Self {
        NativeEvent {
            kind: kind.to_owned(),
            key: None,
            code: None,
            pressed: None,
            error: None,
        }
    }

    fn from_event(ev: Event) -> Option<Self> {
        Some(match ev {
            Event::Key { key, pressed } => NativeEvent {
                key: key.name().map(str::to_owned),
                code: Some(u32::from(key.code())),
                pressed: Some(pressed),
                ..Self::plain("key")
            },
            Event::ActiveSource => Self::plain("activeSource"),
            Event::InactiveSource => Self::plain("inactiveSource"),
            Event::Standby => Self::plain("standby"),
            Event::Connected => Self::plain("connected"),
            Event::Disconnected => Self::plain("disconnected"),
            // Event is #[non_exhaustive]: ignore events a newer crate adds
            // until the bindings know about them.
            _ => return None,
        })
    }
}

/// A `cec_playback::Error`, flattened for JS.
#[napi(object)]
pub struct NativeError {
    /// `ERR_CEC_UNSUPPORTED`, `ERR_CEC_IO`, `ERR_CEC_DEVICE` or `ERR_CEC`.
    pub code: String,
    pub message: String,
    /// For `ERR_CEC_IO`: the OS error number, if there is one.
    pub errno: Option<i32>,
    /// For `ERR_CEC_IO`: what was being done (`open`, `set log addrs`…).
    pub syscall: Option<String>,
}

impl From<&CecError> for NativeError {
    fn from(e: &CecError) -> Self {
        let (code, errno, syscall) = match e {
            CecError::Unsupported => ("ERR_CEC_UNSUPPORTED", None, None),
            CecError::Io { context, source } => (
                "ERR_CEC_IO",
                source.raw_os_error(),
                Some((*context).to_owned()),
            ),
            CecError::Device => ("ERR_CEC_DEVICE", None, None),
            _ => ("ERR_CEC", None, None),
        };
        NativeError {
            code: code.to_owned(),
            message: e.to_string(),
            errno,
            syscall,
        }
    }
}

/// The JS callback that receives [`NativeEvent`]s: no error argument
/// (`CalleeHandled = false`), and strong, so it keeps the event loop alive
/// while the device runs, like a listening socket.
type EventCallback = ThreadsafeFunction<NativeEvent, (), NativeEvent, Status, false>;

/// Delivers device events to JS without blocking the device thread.
struct JsSink(Arc<EventCallback>);

impl EventSink for JsSink {
    fn send(&self, event: Event) -> bool {
        match NativeEvent::from_event(event) {
            Some(ev) => self.0.call(ev, ThreadsafeFunctionCallMode::NonBlocking) == Status::Ok,
            None => true,
        }
    }
}

/// The adapter's addresses.
#[napi(object)]
pub struct NativeState {
    pub connected: bool,
    /// `a.b.c.d`; absent while no sink is connected.
    pub physical_address: Option<String>,
    /// 0–14; absent while no address is claimed.
    pub logical_address: Option<u32>,
}

/// What [`read_phys_addr`] found: an address or a structured error.
#[napi(object)]
pub struct NativePhysAddr {
    /// `a.b.c.d`; absent when no TV is connected to that port (`f.f.f.f`)
    /// or on error.
    pub physical_address: Option<String>,
    pub error: Option<NativeError>,
}

/// Reads the physical address of the CEC device node at `path` without
/// opening a device: cec-playback's `read_phys_addr`, which opens the node
/// read-only, issues `CEC_ADAP_G_PHYS_ADDR` and closes it. Nothing is
/// claimed or sent. Returns errors (structured, so JS gets the errno)
/// instead of throwing.
#[napi]
pub fn read_phys_addr(path: String) -> NativePhysAddr {
    match cec_playback::read_phys_addr(&path) {
        Ok(pa) => NativePhysAddr {
            physical_address: (pa != PhysAddr::INVALID).then(|| pa.to_string()),
            error: None,
        },
        Err(e) => NativePhysAddr {
            physical_address: None,
            error: Some(NativeError::from(&e)),
        },
    }
}

/// The JS `volumeTarget` option as the crate's [`VolumeTarget`].
fn parse_volume_target(s: &str) -> Result<VolumeTarget> {
    match s {
        "auto" => Ok(VolumeTarget::Auto),
        "tv" => Ok(VolumeTarget::Tv),
        "audioSystem" => Ok(VolumeTarget::AudioSystem),
        other => Err(Error::new(
            Status::InvalidArg,
            format!("cec: volumeTarget must be 'auto', 'tv' or 'audioSystem', not {other:?}"),
        )),
    }
}

struct Running {
    device: Arc<Device<AnyTransport>>,
    stop: StopToken,
}

/// A `cec_playback::Device` running on its own thread.
#[napi]
pub struct NativeDevice {
    running: Mutex<Option<Running>>,
    osd_name: Mutex<String>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Default for NativeDevice {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl NativeDevice {
    #[napi(constructor)]
    pub fn new() -> Self {
        NativeDevice {
            running: Mutex::new(None),
            osd_name: Mutex::new(String::new()),
        }
    }

    /// Opens the adapter at `path` with OSD name `osd_name` and starts the
    /// device thread. The volume target is `auto`, `tv` or `audioSystem`
    /// (anything else throws); `match_tv_vendor` is the crate's
    /// `Options::match_tv_vendor`. Returns why the adapter could not be opened
    /// (structured, so JS gets the errno) instead of throwing; `null` on
    /// success.
    #[napi(
        ts_args_type = "path: string, osdName: string, wakeTv: boolean, volumeTarget: 'auto' | 'tv' | 'audioSystem', matchTvVendor: boolean, onEvent: (event: NativeEvent) => void"
    )]
    pub fn open(
        &self,
        path: String,
        osd_name: String,
        wake_tv: bool,
        volume_target: String,
        match_tv_vendor: bool,
        on_event: EventCallback,
    ) -> Result<Option<NativeError>> {
        let volume_target = parse_volume_target(&volume_target)?;
        let mut running = lock(&self.running);
        if running.is_some() {
            return Err(Error::from_reason("cec: device is already open"));
        }
        let transport = match AnyTransport::open(&path, &osd_name) {
            Ok(t) => t,
            Err(e) => return Ok(Some(NativeError::from(&e))),
        };
        let callback = Arc::new(on_event);
        let options = Options::default()
            .with_wake_tv(wake_tv)
            .with_volume_target(volume_target)
            .with_match_tv_vendor(match_tv_vendor);
        let device = Arc::new(Device::new(transport, options, JsSink(callback.clone())));
        let stop = StopToken::new();

        std::thread::Builder::new()
            .name("cec-playback".into())
            .spawn({
                let (device, stop) = (device.clone(), stop.clone());
                move || {
                    let result = device.run(&stop);
                    // Close the fd (unless JS still holds the device, after
                    // an error) before saying we are done.
                    drop(device);
                    if let Err(e) = result {
                        let ev = NativeEvent {
                            error: Some(NativeError::from(&e)),
                            ..NativeEvent::plain("error")
                        };
                        callback.call(ev, ThreadsafeFunctionCallMode::NonBlocking);
                    }
                    callback.call(
                        NativeEvent::plain("closed"),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
            })
            .map_err(|e| Error::from_reason(format!("cec: spawn device thread: {e}")))?;

        *lock(&self.osd_name) = device.osd_name().to_owned();
        *running = Some(Running { device, stop });
        Ok(None)
    }

    fn device(&self) -> Option<Arc<Device<AnyTransport>>> {
        lock(&self.running).as_ref().map(|r| r.device.clone())
    }

    /// One Touch Play. Returns false if the device is closed.
    #[napi]
    pub fn one_touch_play(&self) -> bool {
        self.device().map(|d| d.one_touch_play()).is_some()
    }

    /// Asks the TV to go to standby. Returns false if the device is closed.
    #[napi]
    pub fn standby_tv(&self) -> bool {
        self.device().map(|d| d.standby_tv()).is_some()
    }

    /// Presses and releases Volume Up on the volume target. Returns false
    /// if the device is closed.
    #[napi]
    pub fn volume_up(&self) -> bool {
        self.device().map(|d| d.volume_up()).is_some()
    }

    /// Presses and releases Volume Down on the volume target. Returns
    /// false if the device is closed.
    #[napi]
    pub fn volume_down(&self) -> bool {
        self.device().map(|d| d.volume_down()).is_some()
    }

    /// Presses and releases Mute (a toggle) on the volume target. Returns
    /// false if the device is closed.
    #[napi]
    pub fn mute(&self) -> bool {
        self.device().map(|d| d.mute()).is_some()
    }

    #[napi(getter)]
    pub fn active(&self) -> bool {
        self.device().is_some_and(|d| d.is_active())
    }

    /// Whether an audio system (logical address 5) has been seen on the
    /// bus since the HDMI link came up. False when closed.
    #[napi(getter)]
    pub fn audio_system_present(&self) -> bool {
        self.device().is_some_and(|d| d.audio_system_present())
    }

    /// The TV's vendor ID (24 bits) from its `<Device Vendor ID>`, asked
    /// for on each connect; `null` until the TV answers, after a
    /// disconnect, and when closed.
    #[napi(getter)]
    pub fn tv_vendor_id(&self) -> Option<u32> {
        self.device().and_then(|d| d.tv_vendor_id())
    }

    /// The OSD name the device uses (after truncation and defaulting).
    #[napi(getter)]
    pub fn osd_name(&self) -> String {
        lock(&self.osd_name).clone()
    }

    #[napi]
    pub fn state(&self) -> NativeState {
        let s = match self.device() {
            Some(d) => d.state(),
            None => State::DISCONNECTED,
        };
        NativeState {
            connected: s.is_connected(),
            physical_address: (s.phys != PhysAddr::INVALID).then(|| s.phys.to_string()),
            logical_address: (s.logical != LogicalAddr::UNREGISTERED)
                .then(|| u32::from(s.logical.get())),
        }
    }

    /// Stops the device thread and drops this handle's reference to the
    /// adapter. Returns at once; the thread sends a `closed` event once it
    /// has stopped and the fd is closed. Idempotent.
    #[napi]
    pub fn close(&self) {
        if let Some(r) = lock(&self.running).take() {
            r.stop.stop();
        }
    }
}
