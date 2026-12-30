//! Keeps the computer from falling asleep on its own while a conversation is
//! running (设置 → 通用 → 行为 → 对话运行时不让电脑睡眠). Off by default.
//!
//! Only *idle* sleep is held off: the display still turns off as usual, and
//! closing the lid, pressing the power button or choosing "Sleep" work as
//! always. The hold exists only while the setting is on **and** at least one
//! run is alive, so an idle app never keeps a laptop awake. A run that is only
//! still there for its background commands counts too — sleep would freeze them.
//!
//! One hold for the whole app instead of one per run: `powercfg /requests`
//! (Windows) and `pmset -g assertions` (macOS) then list a single entry with a
//! reason a person can read. It belongs to this process, so the OS drops it by
//! itself when the app exits or crashes.
//!
//! Linux has no counterpart that works without a desktop-specific service, so
//! the setting is not offered there and the hold does nothing.

use std::sync::{Mutex, MutexGuard, PoisonError};

/// What the OS shows next to the app's name in its list of wake requests.
#[cfg(any(windows, target_os = "macos"))]
const REASON: &str = "A conversation is running";

static KEEPER: Mutex<Keeper<Hold>> = Mutex::new(Keeper::new(Hold::acquire));

fn keeper() -> MutexGuard<'static, Keeper<Hold>> {
    // Every update leaves the state consistent, so a poisoned lock is usable.
    KEEPER.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Apply the setting: at startup and after every settings write. Takes effect
/// at once, also for runs that are already going.
pub fn set_enabled(enabled: bool) {
    keeper().set_enabled(enabled);
}

/// Held by a run for as long as it is alive; dropping it (settled, stopped,
/// aborted, panicked) is what lets the computer sleep again.
pub struct Running(());

impl Running {
    pub fn start() -> Self {
        keeper().run_started();
        Self(())
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        keeper().run_ended();
    }
}

/// The bookkeeping, separate from the OS call so it can be tested anywhere.
struct Keeper<H> {
    enabled: bool,
    running: usize,
    hold: Option<H>,
    acquire: fn() -> Result<H, String>,
}

impl<H> Keeper<H> {
    const fn new(acquire: fn() -> Result<H, String>) -> Self {
        Self {
            enabled: false,
            running: 0,
            hold: None,
            acquire,
        }
    }

    fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        self.settle();
    }

    fn run_started(&mut self) {
        self.running += 1;
        self.settle();
    }

    fn run_ended(&mut self) {
        self.running = self.running.saturating_sub(1);
        self.settle();
    }

    fn settle(&mut self) {
        if !self.enabled || self.running == 0 {
            self.hold = None;
        } else if self.hold.is_none() {
            match (self.acquire)() {
                Ok(hold) => self.hold = Some(hold),
                // Not worth failing a run over; the next one asks again.
                Err(error) => eprintln!("[keep-awake] {error}"),
            }
        }
    }
}

/// `PowerRequestSystemRequired` on a power request object. Not
/// `SetThreadExecutionState`: that one belongs to the calling thread, and runs
/// start and end on whichever tokio worker happens to be free.
#[cfg(windows)]
struct Hold(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl Hold {
    fn acquire() -> Result<Self, String> {
        use std::os::windows::io::{FromRawHandle, OwnedHandle};
        use windows::core::PWSTR;
        use windows::Win32::System::Power::{
            PowerCreateRequest, PowerRequestSystemRequired, PowerSetRequest,
        };
        use windows::Win32::System::Threading::{
            POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
        };

        let mut reason: Vec<u16> = REASON.encode_utf16().chain(Some(0)).collect();
        let context = REASON_CONTEXT {
            Version: 0, // POWER_REQUEST_CONTEXT_VERSION
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 {
                SimpleReasonString: PWSTR(reason.as_mut_ptr()),
            },
        };
        // SAFETY: `context` and the NUL-terminated `reason` it points to live
        // until the call returns; the system keeps its own copy.
        let request = unsafe { PowerCreateRequest(&context) }
            .map_err(|e| format!("PowerCreateRequest: {e}"))?;
        // SAFETY: a fresh handle nobody else owns; closed on every path below.
        let owned = unsafe { OwnedHandle::from_raw_handle(request.0) };
        // SAFETY: `request` stays open for as long as `owned` does.
        unsafe { PowerSetRequest(request, PowerRequestSystemRequired) }
            .map_err(|e| format!("PowerSetRequest: {e}"))?;
        Ok(Self(owned))
    }
}

#[cfg(windows)]
impl Drop for Hold {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Power::{PowerClearRequest, PowerRequestSystemRequired};
        // SAFETY: the handle is still open; the field closes it right after.
        let cleared =
            unsafe { PowerClearRequest(HANDLE(self.0.as_raw_handle()), PowerRequestSystemRequired) };
        if let Err(error) = cleared {
            eprintln!("[keep-awake] PowerClearRequest: {error}");
        }
    }
}

/// An IOKit power assertion, what `caffeinate -i` holds.
#[cfg(target_os = "macos")]
struct Hold(iokit::AssertionId);

#[cfg(target_os = "macos")]
mod iokit {
    use objc2_foundation::NSString;

    pub(super) type AssertionId = u32;
    /// `kIOPMAssertionLevelOn`
    pub(super) const LEVEL_ON: u32 = 255;

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        // The two strings are `CFStringRef`; NSString is toll-free bridged.
        pub(super) fn IOPMAssertionCreateWithName(
            kind: *const NSString,
            level: u32,
            name: *const NSString,
            id: *mut AssertionId,
        ) -> i32;
        pub(super) fn IOPMAssertionRelease(id: AssertionId) -> i32;
    }
}

#[cfg(target_os = "macos")]
impl Hold {
    fn acquire() -> Result<Self, String> {
        use objc2_foundation::NSString;

        let kind = NSString::from_str("PreventUserIdleSystemSleep");
        let name = NSString::from_str(REASON);
        let mut id = 0;
        // SAFETY: both strings outlive the call, which copies what it needs,
        // and `id` is a valid place for the result.
        let status = unsafe {
            iokit::IOPMAssertionCreateWithName(&*kind, iokit::LEVEL_ON, &*name, &mut id)
        };
        if status != 0 {
            return Err(format!("IOPMAssertionCreateWithName: {status:#x}"));
        }
        Ok(Self(id))
    }
}

#[cfg(target_os = "macos")]
impl Drop for Hold {
    fn drop(&mut self) {
        // SAFETY: an id `acquire` got from the system, released exactly once.
        let status = unsafe { iokit::IOPMAssertionRelease(self.0) };
        if status != 0 {
            eprintln!("[keep-awake] IOPMAssertionRelease: {status:#x}");
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
struct Hold;

#[cfg(not(any(windows, target_os = "macos")))]
impl Hold {
    fn acquire() -> Result<Self, String> {
        Ok(Self)
    }
}

#[cfg(test)]
mod tests {
    use super::{Hold, Keeper};
    use std::cell::Cell;

    // Per thread, i.e. per test: what the fake OS was asked for.
    thread_local! {
        static HELD: Cell<usize> = const { Cell::new(0) };
        static ASKED: Cell<usize> = const { Cell::new(0) };
        static REFUSE: Cell<bool> = const { Cell::new(false) };
    }

    struct FakeHold;

    impl Drop for FakeHold {
        fn drop(&mut self) {
            HELD.set(HELD.get() - 1);
        }
    }

    fn fake() -> Result<FakeHold, String> {
        ASKED.set(ASKED.get() + 1);
        if REFUSE.get() {
            return Err("refused".into());
        }
        HELD.set(HELD.get() + 1);
        Ok(FakeHold)
    }

    #[test]
    fn off_never_holds_the_computer_awake() {
        let mut keeper = Keeper::new(fake);
        keeper.run_started();
        keeper.run_started();
        keeper.run_ended();
        assert_eq!((HELD.get(), ASKED.get()), (0, 0));
    }

    #[test]
    fn on_without_a_run_does_not_hold_either() {
        let mut keeper = Keeper::new(fake);
        keeper.set_enabled(true);
        assert_eq!((HELD.get(), ASKED.get()), (0, 0));
    }

    #[test]
    fn holds_once_from_the_first_run_to_the_last() {
        let mut keeper = Keeper::new(fake);
        keeper.set_enabled(true);
        keeper.run_started();
        keeper.run_started();
        assert_eq!((HELD.get(), ASKED.get()), (1, 1));
        keeper.run_ended();
        assert_eq!(HELD.get(), 1, "one conversation is still running");
        keeper.run_ended();
        assert_eq!(HELD.get(), 0);
        keeper.run_started();
        assert_eq!((HELD.get(), ASKED.get()), (1, 2));
    }

    #[test]
    fn switching_applies_to_a_run_that_is_already_going() {
        let mut keeper = Keeper::new(fake);
        keeper.run_started();
        keeper.set_enabled(true);
        assert_eq!(HELD.get(), 1);
        keeper.set_enabled(true);
        assert_eq!(ASKED.get(), 1, "saving an unrelated setting asks nothing");
        keeper.set_enabled(false);
        assert_eq!(HELD.get(), 0);
        keeper.run_ended();
        keeper.set_enabled(true);
        assert_eq!(HELD.get(), 0);
    }

    #[test]
    fn a_refused_request_is_retried_with_the_next_run() {
        let mut keeper = Keeper::new(fake);
        keeper.set_enabled(true);
        REFUSE.set(true);
        keeper.run_started();
        assert_eq!((HELD.get(), ASKED.get()), (0, 1));
        REFUSE.set(false);
        keeper.run_started();
        assert_eq!((HELD.get(), ASKED.get()), (1, 2));
    }

    #[test]
    fn an_extra_end_does_not_wrap_around() {
        let mut keeper = Keeper::new(fake);
        keeper.set_enabled(true);
        keeper.run_ended();
        assert_eq!(HELD.get(), 0);
        keeper.run_started();
        keeper.run_ended();
        assert_eq!(HELD.get(), 0);
    }

    /// The real call of the platform the tests run on.
    #[test]
    fn the_system_grants_and_takes_back_the_hold() {
        let first = Hold::acquire().expect("the system refused the hold");
        drop(first);
        drop(Hold::acquire().expect("a second hold after the first one was released"));
    }
}
