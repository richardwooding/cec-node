//! A minimal TV for the vivid integration tests (feature `test-helpers`,
//! Linux only; never in published binaries), driven with raw ioctls on the
//! vivid HDMI input's CEC adapter. Ported from cec-rs's
//! `src/vivid_tests.rs`; that crate keeps the kernel ABI private, so the
//! structs and ioctl numbers are copied here.
//!
//! The fd is blocking: `CEC_ADAP_S_LOG_ADDRS` returns once the address is
//! claimed and `CEC_TRANSMIT` once the frame was acked (or not). Those, and
//! waiting for a message, run on the libuv thread pool (`AsyncTask`), so
//! the event loop keeps delivering device events meanwhile.

use std::fs::{File, OpenOptions};
use std::io;
use std::mem::size_of;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use napi::bindgen_prelude::*;
use napi_derive::napi;

/// `struct cec_msg`
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CecMsg {
    tx_ts: u64,
    rx_ts: u64,
    len: u32,
    timeout: u32,
    sequence: u32,
    flags: u32,
    msg: [u8; 16],
    reply: u8,
    rx_status: u8,
    tx_status: u8,
    tx_arb_lost_cnt: u8,
    tx_nack_cnt: u8,
    tx_low_drive_cnt: u8,
    tx_error_cnt: u8,
}

/// `struct cec_log_addrs`
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CecLogAddrs {
    log_addr: [u8; 4],
    log_addr_mask: u16,
    cec_version: u8,
    num_log_addrs: u8,
    vendor_id: u32,
    flags: u32,
    osd_name: [u8; 15],
    primary_device_type: [u8; 4],
    log_addr_type: [u8; 4],
    all_device_types: [u8; 4],
    features: [[u8; 12]; 4],
}

/// `struct cec_event`, with the payload union as `raw`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CecEvent {
    ts: u64,
    event: u32,
    flags: u32,
    raw: [u32; 16],
}

/// `struct v4l2_control`
#[repr(C)]
struct V4l2Control {
    id: u32,
    value: i32,
}

const _: () = assert!(size_of::<CecMsg>() == 56);
const _: () = assert!(size_of::<CecLogAddrs>() == 92);
const _: () = assert!(size_of::<CecEvent>() == 80);

const CEC_MODE_INITIATOR: u32 = 0x1;
const CEC_MODE_FOLLOWER: u32 = 0x1 << 4;
const CEC_LOG_ADDR_TYPE_TV: u8 = 0;
const CEC_OP_PRIM_DEVTYPE_TV: u8 = 0;
const CEC_OP_ALL_DEVTYPE_TV: u8 = 0x80;
const CEC_OP_CEC_VERSION_1_4: u8 = 5;
const CEC_VENDOR_ID_NONE: u32 = 0xffff_ffff;
const CEC_LOG_ADDR_INVALID: u8 = 0xff;
const CEC_TX_STATUS_OK: u8 = 1 << 0;

// asm-generic ioctl encoding (x86, arm and arm64: every target we build).
const fn ioc(dir: u32, ty: u8, nr: u32, size: usize) -> u32 {
    (dir << 30) | ((size as u32) << 16) | ((ty as u32) << 8) | nr
}
const W: u32 = 1;
const R: u32 = 2;
const CEC_ADAP_S_LOG_ADDRS: u32 = ioc(R | W, b'a', 4, size_of::<CecLogAddrs>());
const CEC_TRANSMIT: u32 = ioc(R | W, b'a', 5, size_of::<CecMsg>());
const CEC_RECEIVE: u32 = ioc(R | W, b'a', 6, size_of::<CecMsg>());
const CEC_DQEVENT: u32 = ioc(R | W, b'a', 7, size_of::<CecEvent>());
const CEC_S_MODE: u32 = ioc(W, b'a', 9, size_of::<u32>());
const VIDIOC_S_CTRL: u32 = ioc(R | W, b'V', 28, size_of::<V4l2Control>());

// The values cec-rs checks.
const _: () = assert!(CEC_ADAP_S_LOG_ADDRS == 0xc05c_6104);
const _: () = assert!(CEC_TRANSMIT == 0xc038_6105);
const _: () = assert!(CEC_RECEIVE == 0xc038_6106);
const _: () = assert!(CEC_DQEVENT == 0xc050_6107);
const _: () = assert!(CEC_S_MODE == 0x4004_6109);
const _: () = assert!(VIDIOC_S_CTRL == 0xc008_561c);

/// # Safety
/// `req` must be an ioctl that reads and/or writes exactly one `T`.
unsafe fn ioctl<T>(fd: RawFd, req: u32, arg: *mut T) -> io::Result<()> {
    if libc::ioctl(fd, req as _, arg) < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn err(what: &str, e: io::Error) -> Error {
    Error::from_reason(format!("vivid TV: {what}: {e}"))
}

/// Claims logical address 0 as a TV, starting from scratch so that the
/// test doesn't depend on what an earlier run left configured.
fn claim(fd: RawFd) -> Result<()> {
    let mut mode = CEC_MODE_INITIATOR | CEC_MODE_FOLLOWER;
    // SAFETY: CEC_S_MODE takes a __u32.
    unsafe { ioctl(fd, CEC_S_MODE, &mut mode) }.map_err(|e| err("set mode", e))?;
    let mut none = CecLogAddrs::default();
    // SAFETY: CEC_ADAP_S_LOG_ADDRS reads and writes a struct cec_log_addrs.
    unsafe { ioctl(fd, CEC_ADAP_S_LOG_ADDRS, &mut none) }.map_err(|e| err("clear addrs", e))?;
    let mut la = CecLogAddrs {
        log_addr: [CEC_LOG_ADDR_INVALID; 4],
        cec_version: CEC_OP_CEC_VERSION_1_4,
        num_log_addrs: 1,
        vendor_id: CEC_VENDOR_ID_NONE,
        ..CecLogAddrs::default()
    };
    la.osd_name[..2].copy_from_slice(b"TV");
    la.primary_device_type[0] = CEC_OP_PRIM_DEVTYPE_TV;
    la.log_addr_type[0] = CEC_LOG_ADDR_TYPE_TV;
    la.all_device_types[0] = CEC_OP_ALL_DEVTYPE_TV;
    // SAFETY: as above. Blocking fd: returns when the claim is done.
    unsafe { ioctl(fd, CEC_ADAP_S_LOG_ADDRS, &mut la) }.map_err(|e| err("claim", e))?;
    if la.log_addr[0] != 0 {
        return Err(Error::from_reason(format!(
            "vivid TV: got logical address {}, not 0",
            la.log_addr[0]
        )));
    }
    Ok(())
}

pub struct OpenTask(String);

impl Task for OpenTask {
    type Output = File;
    type JsValue = VividTv;

    fn compute(&mut self) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&self.0)
            .map_err(|e| err(&format!("open {}", self.0), e))?;
        claim(file.as_raw_fd())?;
        Ok(file)
    }

    fn resolve(&mut self, _: Env, file: File) -> Result<VividTv> {
        Ok(VividTv {
            file: Some(Arc::new(file)),
        })
    }
}

pub struct TransmitTask(Arc<File>, Vec<u8>);

impl Task for TransmitTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> Result<bool> {
        if self.1.is_empty() || self.1.len() > 16 {
            return Err(Error::from_reason("vivid TV: a frame is 1-16 bytes"));
        }
        let mut cm = CecMsg::default();
        cm.msg[..self.1.len()].copy_from_slice(&self.1);
        cm.len = self.1.len() as u32;
        // SAFETY: CEC_TRANSMIT reads and writes a struct cec_msg.
        unsafe { ioctl(self.0.as_raw_fd(), CEC_TRANSMIT, &mut cm) }
            .map_err(|e| err("transmit", e))?;
        Ok(cm.tx_status & CEC_TX_STATUS_OK != 0)
    }

    fn resolve(&mut self, _: Env, acked: bool) -> Result<bool> {
        Ok(acked)
    }
}

pub struct RecvTask(Arc<File>, Duration);

impl Task for RecvTask {
    type Output = Option<Vec<u8>>;
    type JsValue = Option<Vec<u8>>;

    fn compute(&mut self) -> Result<Option<Vec<u8>>> {
        let fd = self.0.as_raw_fd();
        let deadline = Instant::now() + self.1;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let mut pfd = libc::pollfd {
                fd,
                events: libc::POLLIN | libc::POLLPRI,
                revents: 0,
            };
            let ms = remaining.as_millis().min(i32::MAX as u128) as i32;
            // SAFETY: one valid pollfd.
            let n = unsafe { libc::poll(&mut pfd, 1, ms) };
            if n < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err("poll", e));
            }
            if n == 0 {
                return Ok(None);
            }
            if pfd.revents & libc::POLLPRI != 0 {
                let mut ev = CecEvent::default();
                // SAFETY: CEC_DQEVENT reads and writes a struct cec_event.
                let _ = unsafe { ioctl(fd, CEC_DQEVENT, &mut ev) };
            }
            if pfd.revents & libc::POLLIN != 0 {
                let mut cm = CecMsg::default();
                // SAFETY: CEC_RECEIVE reads and writes a struct cec_msg.
                unsafe { ioctl(fd, CEC_RECEIVE, &mut cm) }.map_err(|e| err("receive", e))?;
                let len = (cm.len as usize).min(16);
                if len > 0 {
                    return Ok(Some(cm.msg[..len].to_vec()));
                }
            }
        }
    }

    fn resolve(&mut self, _: Env, msg: Option<Vec<u8>>) -> Result<Option<Vec<u8>>> {
        Ok(msg)
    }
}

/// The TV side of a vivid pair, at logical address 0.
#[napi]
pub struct VividTv {
    file: Option<Arc<File>>,
}

#[napi]
impl VividTv {
    /// Opens the vivid HDMI input's CEC node and claims the TV address.
    #[napi(ts_return_type = "Promise<VividTv>")]
    pub fn open(path: String) -> AsyncTask<OpenTask> {
        AsyncTask::new(OpenTask(path))
    }

    fn file(&self) -> Result<Arc<File>> {
        self.file
            .clone()
            .ok_or_else(|| Error::from_reason("vivid TV: closed"))
    }

    /// Sends a frame (header, opcode, operands); resolves whether the
    /// destination acked it.
    #[napi(ts_return_type = "Promise<boolean>")]
    pub fn transmit(&self, frame: Vec<u8>) -> Result<AsyncTask<TransmitTask>> {
        Ok(AsyncTask::new(TransmitTask(self.file()?, frame)))
    }

    /// Resolves the next received frame, or null after `timeout_ms`.
    #[napi(ts_return_type = "Promise<Array<number> | null>")]
    pub fn recv(&self, timeout_ms: u32) -> Result<AsyncTask<RecvTask>> {
        Ok(AsyncTask::new(RecvTask(
            self.file()?,
            Duration::from_millis(timeout_ms.into()),
        )))
    }

    /// Releases the fd (once pending operations finish).
    #[napi]
    pub fn close(&mut self) {
        self.file = None;
    }
}

/// Sets a V4L2 control: vivid's `hdmi_000_0_is_connected_to` on the
/// input's capture node does the hotplug.
// Exported to JS only; the Rust test target never calls it.
#[cfg_attr(test, allow(dead_code))]
#[napi]
pub fn vivid_set_control(video: String, id: u32, value: i32) -> Result<()> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&video)
        .map_err(|e| err(&format!("open {video}"), e))?;
    let mut c = V4l2Control { id, value };
    // SAFETY: VIDIOC_S_CTRL reads and writes a struct v4l2_control.
    unsafe { ioctl(f.as_raw_fd(), VIDIOC_S_CTRL, &mut c) }
        .map_err(|e| err(&format!("VIDIOC_S_CTRL {id:#x}={value}"), e))
}
