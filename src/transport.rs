//! The transport a [`NativeDevice`](crate::NativeDevice) runs on: the real
//! adapter, or (in test builds only) a mock.

use std::time::Duration;

use cec_playback::{Adapter, Error, Message, Received, State, Transport};

pub enum AnyTransport {
    Adapter(Adapter),
    #[cfg(feature = "test-helpers")]
    Mock(std::sync::Arc<crate::mock::MockTransport>),
}

impl AnyTransport {
    /// Opens `path` as a Linux CEC adapter. In test builds, `mock:<id>`
    /// names a `MockBus` instead.
    pub fn open(path: &str, osd_name: &str) -> Result<Self, Error> {
        #[cfg(feature = "test-helpers")]
        if let Some(id) = path.strip_prefix("mock:") {
            return crate::mock::attach(id, osd_name).map(AnyTransport::Mock);
        }
        Adapter::open(path, osd_name).map(AnyTransport::Adapter)
    }
}

impl Transport for AnyTransport {
    fn receive(&self, timeout: Duration) -> Result<Option<Received>, Error> {
        match self {
            AnyTransport::Adapter(a) => a.receive(timeout),
            #[cfg(feature = "test-helpers")]
            AnyTransport::Mock(m) => m.receive(timeout),
        }
    }

    fn transmit(&self, msg: &Message) -> Result<(), Error> {
        match self {
            AnyTransport::Adapter(a) => a.transmit(msg),
            #[cfg(feature = "test-helpers")]
            AnyTransport::Mock(m) => m.transmit(msg),
        }
    }

    fn state(&self) -> State {
        match self {
            AnyTransport::Adapter(a) => a.state(),
            #[cfg(feature = "test-helpers")]
            AnyTransport::Mock(m) => m.state(),
        }
    }

    fn osd_name(&self) -> Option<&str> {
        match self {
            AnyTransport::Adapter(a) => Transport::osd_name(a),
            #[cfg(feature = "test-helpers")]
            AnyTransport::Mock(m) => Transport::osd_name(&**m),
        }
    }

    fn set_vendor_id(&self, vendor_id: u32) -> Result<(), Error> {
        match self {
            AnyTransport::Adapter(a) => Transport::set_vendor_id(a, vendor_id),
            #[cfg(feature = "test-helpers")]
            AnyTransport::Mock(m) => Transport::set_vendor_id(&**m, vendor_id),
        }
    }
}
