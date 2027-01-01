//! A scripted transport for the JS unit tests (feature `test-helpers`
//! only; never in published binaries).
//!
//! JS creates a `MockBus`, opens a device on its `path` (`mock:<id>`),
//! feeds it frames and state changes, and reads back what the device
//! transmitted. It behaves like the Linux adapter where that matters: it
//! has an OSD name of its own (the one given at open, defaulting to
//! `Linux`), and `state()` reflects a state change as soon as it is
//! queued, as the kernel's does. `set_vendor_id` records its calls (and
//! fails on request) but changes nothing: the test drives the re-claim's
//! state changes itself.

use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;

use cec_playback::{Error as CecError, LogicalAddr, Message, PhysAddr, Received, State, Transport};
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::lock;

enum Input {
    Received(Received),
    Fail,
}

pub struct MockTransport {
    tx: Mutex<Sender<Input>>,
    rx: Mutex<Receiver<Input>>,
    state: Mutex<State>,
    sent: Mutex<Vec<Vec<u8>>>,
    osd_name: OnceLock<String>,
    vendor_calls: Mutex<Vec<u32>>,
    vendor_fail: AtomicBool,
}

static BUSES: LazyLock<Mutex<HashMap<u32, Arc<MockTransport>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// Opens the bus `id` for a device, as `Adapter::open` would.
pub fn attach(id: &str, osd_name: &str) -> std::result::Result<Arc<MockTransport>, CecError> {
    let not_found = || CecError::Io {
        context: "open",
        source: io::Error::from_raw_os_error(libc::ENOENT),
    };
    let id: u32 = id.parse().map_err(|_| not_found())?;
    let bus = lock(&BUSES).get(&id).cloned().ok_or_else(not_found)?;
    let name: String = osd_name
        .chars()
        .scan(0, |n, c| {
            *n += c.len_utf8();
            (*n <= 14).then_some(c)
        })
        .collect();
    let name = if name.is_empty() {
        "Linux".to_owned()
    } else {
        name
    };
    if bus.osd_name.set(name).is_err() {
        return Err(CecError::Io {
            context: "open",
            source: io::Error::from_raw_os_error(libc::EBUSY),
        });
    }
    Ok(bus)
}

impl Transport for MockTransport {
    fn receive(&self, timeout: Duration) -> std::result::Result<Option<Received>, CecError> {
        match lock(&self.rx).recv_timeout(timeout) {
            Ok(Input::Received(r)) => Ok(Some(r)),
            Ok(Input::Fail) => Err(CecError::Device),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => Ok(None),
        }
    }

    fn transmit(&self, msg: &Message) -> std::result::Result<(), CecError> {
        lock(&self.sent).push(msg.encode()?);
        Ok(())
    }

    fn state(&self) -> State {
        *lock(&self.state)
    }

    fn osd_name(&self) -> Option<&str> {
        self.osd_name.get().map(String::as_str)
    }

    fn set_vendor_id(&self, vendor_id: u32) -> std::result::Result<(), CecError> {
        lock(&self.vendor_calls).push(vendor_id);
        if self.vendor_fail.load(Ordering::Relaxed) {
            return Err(CecError::Io {
                context: "set log addrs",
                source: io::Error::from_raw_os_error(libc::EBUSY),
            });
        }
        Ok(())
    }
}

/// A fake CEC bus for the unit tests.
#[napi]
pub struct MockBus {
    id: u32,
    bus: Arc<MockTransport>,
}

impl Default for MockBus {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl MockBus {
    #[napi(constructor)]
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        let bus = Arc::new(MockTransport {
            tx: Mutex::new(tx),
            rx: Mutex::new(rx),
            state: Mutex::new(State::DISCONNECTED),
            sent: Mutex::new(Vec::new()),
            osd_name: OnceLock::new(),
            vendor_calls: Mutex::new(Vec::new()),
            vendor_fail: AtomicBool::new(false),
        });
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        lock(&BUSES).insert(id, bus.clone());
        MockBus { id, bus }
    }

    /// The path to pass to `CecDevice.open`.
    #[napi(getter)]
    pub fn path(&self) -> String {
        format!("mock:{}", self.id)
    }

    /// The OSD name the device opened the bus with.
    #[napi(getter)]
    pub fn osd_name(&self) -> Option<String> {
        self.bus.osd_name.get().cloned()
    }

    fn push(&self, input: Input) {
        let _ = lock(&self.bus.tx).send(input);
    }

    /// Delivers a frame (header byte, opcode, operands) to the device.
    #[napi]
    pub fn deliver(&self, frame: Vec<u8>) -> Result<()> {
        let msg = Message::decode(&frame).map_err(|e| Error::from_reason(e.to_string()))?;
        self.push(Input::Received(Received::Message(msg)));
        Ok(())
    }

    /// Changes the adapter's addresses (`0xffff` / 15: none) and tells the
    /// device.
    #[napi]
    pub fn set_state(&self, phys: u32, logical: u32) -> Result<()> {
        let phys = u16::try_from(phys).map_err(|_| Error::from_reason("phys out of range"))?;
        let logical = u8::try_from(logical)
            .ok()
            .and_then(LogicalAddr::new)
            .ok_or_else(|| Error::from_reason("logical out of range"))?;
        let s = State {
            phys: PhysAddr(phys),
            logical,
        };
        *lock(&self.bus.state) = s;
        self.push(Input::Received(Received::State(s)));
        Ok(())
    }

    /// Makes the device's next receive fail, as when the adapter goes away.
    #[napi]
    pub fn fail(&self) {
        self.push(Input::Fail);
    }

    /// The frames the device has transmitted so far.
    #[napi]
    pub fn transmitted(&self) -> Vec<Vec<u8>> {
        lock(&self.bus.sent).clone()
    }

    /// The vendor IDs the device asked the transport to claim
    /// (`Transport::set_vendor_id`), in order.
    #[napi]
    pub fn vendor_id_calls(&self) -> Vec<u32> {
        lock(&self.bus.vendor_calls).clone()
    }

    /// Makes `set_vendor_id` fail (`EBUSY`) while `fail` is true.
    #[napi]
    pub fn set_vendor_id_fails(&self, fail: bool) {
        self.bus.vendor_fail.store(fail, Ordering::Relaxed);
    }

    /// Forgets the transmitted frames.
    #[napi]
    pub fn clear_transmitted(&self) {
        lock(&self.bus.sent).clear();
    }
}
