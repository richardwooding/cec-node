//! A minimal TV for the vivid integration tests (feature `test-helpers`,
//! Linux only; never in published binaries), driven with raw ioctls on the
//! vivid HDMI input's CEC adapter. Ported from cec-rs's
//! `src/vivid_tests.rs`; the kernel structs, constants and ioctl numbers
//! come from cec-rs's `abi` module, which `test-helpers` enables.
//!
//! The fd is blocking: `CEC_ADAP_S_LOG_ADDRS` returns once the address is
//! claimed and `CEC_TRANSMIT` once the frame was acked (or not). Those, and
//! waiting for a message, run on the libuv thread pool (`AsyncTask`), so
//! the event loop keeps delivering device events meanwhile.

use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use cec_playback::abi::{
    CecEvent, CecLogAddrs, CecMsg, V4l2Control, CEC_ADAP_G_LOG_ADDRS, CEC_ADAP_S_LOG_ADDRS,
    CEC_DQEVENT, CEC_LOG_ADDRS_FL_ALLOW_UNREG_FALLBACK, CEC_LOG_ADDR_INVALID,
    CEC_LOG_ADDR_TYPE_AUDIOSYSTEM, CEC_LOG_ADDR_TYPE_PLAYBACK, CEC_LOG_ADDR_TYPE_TV,
    CEC_MAX_MSG_SIZE, CEC_MODE_FOLLOWER, CEC_MODE_INITIATOR, CEC_OP_ALL_DEVTYPE_AUDIOSYSTEM,
    CEC_OP_ALL_DEVTYPE_PLAYBACK, CEC_OP_ALL_DEVTYPE_TV, CEC_OP_CEC_VERSION_1_4,
    CEC_OP_PRIM_DEVTYPE_AUDIOSYSTEM, CEC_OP_PRIM_DEVTYPE_PLAYBACK, CEC_OP_PRIM_DEVTYPE_TV,
    CEC_RECEIVE, CEC_S_MODE, CEC_TRANSMIT, CEC_TX_STATUS_OK, CEC_VENDOR_ID_NONE, VIDIOC_S_CTRL,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;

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

/// Claims logical address 0 as a TV (and, with `audio_system`, 5 as an
/// audio system on the same adapter) with vendor ID `vendor_id`
/// (`CEC_VENDOR_ID_NONE` for none; the kernel then answers `<Give Device
/// Vendor ID>` with it), starting from scratch so that the test doesn't
/// depend on what an earlier run left configured.
fn claim(fd: RawFd, audio_system: bool, vendor_id: u32) -> Result<()> {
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
        vendor_id,
        ..CecLogAddrs::default()
    };
    la.osd_name[..2].copy_from_slice(b"TV");
    la.primary_device_type[0] = CEC_OP_PRIM_DEVTYPE_TV;
    la.log_addr_type[0] = CEC_LOG_ADDR_TYPE_TV;
    la.all_device_types[0] = CEC_OP_ALL_DEVTYPE_TV;
    if audio_system {
        la.num_log_addrs = 2;
        la.primary_device_type[1] = CEC_OP_PRIM_DEVTYPE_AUDIOSYSTEM;
        la.log_addr_type[1] = CEC_LOG_ADDR_TYPE_AUDIOSYSTEM;
        la.all_device_types[1] = CEC_OP_ALL_DEVTYPE_AUDIOSYSTEM;
    }
    // SAFETY: as above. Blocking fd: returns when the claim is done.
    unsafe { ioctl(fd, CEC_ADAP_S_LOG_ADDRS, &mut la) }.map_err(|e| err("claim", e))?;
    if la.log_addr[0] != 0 {
        return Err(Error::from_reason(format!(
            "vivid TV: got logical address {}, not 0",
            la.log_addr[0]
        )));
    }
    if audio_system && la.log_addr[1] != 5 {
        return Err(Error::from_reason(format!(
            "vivid TV: got audio system address {}, not 5",
            la.log_addr[1]
        )));
    }
    Ok(())
}

pub struct OpenTask(String, bool, u32);

impl Task for OpenTask {
    type Output = File;
    type JsValue = VividTv;

    fn compute(&mut self) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&self.0)
            .map_err(|e| err(&format!("open {}", self.0), e))?;
        claim(file.as_raw_fd(), self.1, self.2)?;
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
        if self.1.is_empty() || self.1.len() > CEC_MAX_MSG_SIZE {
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
                let len = (cm.len as usize).min(CEC_MAX_MSG_SIZE);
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
    /// Opens the vivid HDMI input's CEC node and claims the TV address
    /// (and 5 as an audio system too, with `audio_system`), with vendor ID
    /// `vendor_id` (default: none).
    #[napi(ts_return_type = "Promise<VividTv>")]
    pub fn open(
        path: String,
        audio_system: Option<bool>,
        vendor_id: Option<u32>,
    ) -> AsyncTask<OpenTask> {
        AsyncTask::new(OpenTask(
            path,
            audio_system.unwrap_or(false),
            vendor_id.unwrap_or(CEC_VENDOR_ID_NONE),
        ))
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

/// Unconfigures a CEC adapter (no logical addresses), e.g. the playback
/// side, which keeps what an earlier test claimed after its fd is closed.
// Exported to JS only; the Rust test target never calls it.
#[cfg_attr(test, allow(dead_code))]
#[napi]
pub fn vivid_clear_log_addrs(path: String) -> Result<()> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|e| err(&format!("open {path}"), e))?;
    let mut none = CecLogAddrs::default();
    // SAFETY: CEC_ADAP_S_LOG_ADDRS reads and writes a struct cec_log_addrs.
    unsafe { ioctl(f.as_raw_fd(), CEC_ADAP_S_LOG_ADDRS, &mut none) }
        .map_err(|e| err("clear addrs", e))
}

/// A CEC adapter's claimed logical addresses, as a bitmask.
// Exported to JS only; the Rust test target never calls it.
#[cfg_attr(test, allow(dead_code))]
#[napi]
pub fn vivid_log_addr_mask(path: String) -> Result<u32> {
    let f = File::open(&path).map_err(|e| err(&format!("open {path}"), e))?;
    let mut la = CecLogAddrs::default();
    // SAFETY: CEC_ADAP_G_LOG_ADDRS writes a struct cec_log_addrs.
    unsafe { ioctl(f.as_raw_fd(), CEC_ADAP_G_LOG_ADDRS, &mut la) }
        .map_err(|e| err("get addrs", e))?;
    Ok(u32::from(la.log_addr_mask))
}

/// A CEC adapter's configuration, as far as the tests need it.
#[napi(object)]
pub struct VividLogAddrs {
    pub vendor_id: u32,
    pub num_log_addrs: u32,
    /// The first logical address (15 if none).
    pub log_addr: u32,
}

/// A CEC adapter's vendor ID and first logical address
/// (`CEC_ADAP_G_LOG_ADDRS`).
// Exported to JS only; the Rust test target never calls it.
#[cfg_attr(test, allow(dead_code))]
#[napi]
pub fn vivid_log_addrs(path: String) -> Result<VividLogAddrs> {
    let f = File::open(&path).map_err(|e| err(&format!("open {path}"), e))?;
    let mut la = CecLogAddrs::default();
    // SAFETY: CEC_ADAP_G_LOG_ADDRS writes a struct cec_log_addrs.
    unsafe { ioctl(f.as_raw_fd(), CEC_ADAP_G_LOG_ADDRS, &mut la) }
        .map_err(|e| err("get addrs", e))?;
    Ok(VividLogAddrs {
        vendor_id: la.vendor_id,
        num_log_addrs: u32::from(la.num_log_addrs),
        log_addr: u32::from(la.log_addr[0]),
    })
}

/// Leaves the playback adapter at `path` claimed as logical address 4 with
/// no vendor ID and OSD name `osd_name`, the configuration the tests
/// expect. Claiming right after an address was dropped can find vivid
/// still answering polls for it, so the claim falls back to the next
/// playback address (8): claim again until it lands on 4. The kernel
/// refuses with `EBUSY` while it is still claiming; that is retried too.
/// The fd is blocking, so each claim is waited for. Gives up after 10 s.
/// (Go's `restorePlayback`; cec-rs's `RestorePlayback`.)
// Exported to JS only; the Rust test target never calls it.
#[cfg_attr(test, allow(dead_code))]
#[napi]
pub fn vivid_restore_playback(path: String, osd_name: String) -> Result<()> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|e| err(&format!("open {path}"), e))?;
    let fd = f.as_raw_fd();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let mut cur = CecLogAddrs::default();
        // SAFETY: CEC_ADAP_G_LOG_ADDRS writes a struct cec_log_addrs.
        unsafe { ioctl(fd, CEC_ADAP_G_LOG_ADDRS, &mut cur) }.map_err(|e| err("get addrs", e))?;
        if cur.num_log_addrs == 1 && cur.log_addr[0] == 4 && cur.vendor_id == CEC_VENDOR_ID_NONE {
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err(Error::from_reason(format!(
                "vivid playback: could not restore logical address 4 with no vendor ID (have {}, vendor {:#x})",
                cur.log_addr[0], cur.vendor_id
            )));
        }
        let mut none = CecLogAddrs::default();
        let mut la = CecLogAddrs {
            log_addr: [CEC_LOG_ADDR_INVALID; 4],
            cec_version: CEC_OP_CEC_VERSION_1_4,
            num_log_addrs: 1,
            vendor_id: CEC_VENDOR_ID_NONE,
            flags: CEC_LOG_ADDRS_FL_ALLOW_UNREG_FALLBACK,
            ..CecLogAddrs::default()
        };
        let name = osd_name.as_bytes();
        let n = name.len().min(14);
        la.osd_name[..n].copy_from_slice(&name[..n]);
        la.primary_device_type[0] = CEC_OP_PRIM_DEVTYPE_PLAYBACK;
        la.log_addr_type[0] = CEC_LOG_ADDR_TYPE_PLAYBACK;
        la.all_device_types[0] = CEC_OP_ALL_DEVTYPE_PLAYBACK;
        // SAFETY: CEC_ADAP_S_LOG_ADDRS reads and writes a struct cec_log_addrs.
        let r = unsafe { ioctl(fd, CEC_ADAP_S_LOG_ADDRS, &mut none) }
            .and_then(|()| unsafe { ioctl(fd, CEC_ADAP_S_LOG_ADDRS, &mut la) });
        match r {
            Ok(()) => {}
            Err(e) if e.raw_os_error() == Some(libc::EBUSY) => {}
            Err(e) => return Err(err("set log addrs", e)),
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}
