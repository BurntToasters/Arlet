//! Pauses playback on system suspend, when the output in use goes away
//! (unplugged, Bluetooth dropped), and when closing the lid turns the display
//! off. Pauses go out as the `windows-media-control` "pause" event. Screen lock
//! is not a trigger. See `docs/WINDOWS_MEDIA_INTEGRATION.md`.
//!
//! Failure modes:
//! - Duplicate pauses: a default change fires once per role; device ids are
//!   compared, so only the first can pause.
//! - Plugging headphones in, or switching the default by hand, leaves the old
//!   device active: no pause. Unplugging may name the new default first, so a
//!   device that goes away just after being left also pauses.
//! - COM: the notifier lives on its own MTA thread. Windows forbids locks and
//!   final device releases in its callbacks, so they only forward events.
//! - Callback outliving the app: only process-lifetime state is used.
//! - Panics across FFI: callbacks run under `catch_unwind` (a no-op in release,
//!   which aborts on panic).
//! - Registration failure: logged; the app runs without these pauses.
//! - Lid: docked with an external display on, or a display timeout with the lid
//!   open or long closed, does not pause. A registration seed never pauses.

use std::time::{Duration, Instant};
use tauri::AppHandle;

/// A display that goes off this soon after the lid shut went off because of it.
const LID_CLOSE_WINDOW: Duration = Duration::from_secs(5);

/// A device that goes away this soon after the default left it is the reason
/// the default moved.
const DEVICE_LOSS_WINDOW: Duration = Duration::from_secs(3);

/// Whether a display-off belongs to a lid close. `None` means the lid was not
/// seen closing, as when it was already shut at startup.
pub fn display_off_pauses(since_lid_closed: Option<Duration>) -> bool {
    since_lid_closed.is_some_and(|since| since <= LID_CLOSE_WINDOW)
}

/// Whether a device going away is the output playback was just moved off.
/// `left` is that device and how long ago the default moved.
pub fn device_loss_pauses(left: Option<(&str, Duration)>, lost: &str) -> bool {
    left.is_some_and(|(id, since)| id == lost && since <= DEVICE_LOSS_WINDOW)
}

/// `PBT_APMSUSPEND`: the system is entering sleep or hibernation. The query
/// form (`PBT_APMQUERYSUSPEND`, 0) is not a pause because it can be denied.
const PBT_APMSUSPEND: u32 = 0x0004;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Flow {
    Render,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Console,
    Multimedia,
    Other,
}

/// True for power notifications that mean the system is going to sleep.
pub fn pauses_on_power_event(event: u32) -> bool {
    event == PBT_APMSUSPEND
}

/// Pause decision for a default-device change. A change pauses only when the
/// previous output is already gone or inactive; a newly added device does not
/// count. `DefaultRenderTracker::observe_lost` covers one that goes later.
pub fn should_pause_on_default_change(
    playing: bool,
    flow: Flow,
    role: Role,
    previous_active: bool,
) -> bool {
    playing
        && flow == Flow::Render
        && matches!(role, Role::Console | Role::Multimedia)
        && !previous_active
}

/// Remembers the last default render device so a change is handled once,
/// however many role notifications Windows sends for it.
#[derive(Debug)]
pub struct DefaultRenderTracker {
    last_id: Option<String>,
    /// The output playback was moved off while it still read as active.
    left: Option<(String, Instant)>,
}

impl DefaultRenderTracker {
    pub const fn new() -> Self {
        Self {
            last_id: None,
            left: None,
        }
    }

    /// Records the device that is default at startup, so the first real
    /// change is compared against it.
    pub fn seed(&mut self, id: &str) {
        self.last_id = Some(id.to_string());
    }

    pub fn last_id(&self) -> Option<&str> {
        self.last_id.as_deref()
    }

    /// Returns true when this notification should pause playback.
    /// `previous_active` is whether the device recorded before this
    /// notification is still active; the caller queries it only on a change.
    pub fn observe(
        &mut self,
        playing: bool,
        flow: Flow,
        role: Role,
        id: &str,
        previous_active: bool,
        now: Instant,
    ) -> bool {
        if flow != Flow::Render || role == Role::Other || self.last_id.as_deref() == Some(id) {
            return false;
        }
        let previous = self.last_id.replace(id.to_string());
        self.left = previous
            .filter(|_| playing && previous_active)
            .map(|old| (old, now));
        should_pause_on_default_change(playing, flow, role, previous_active)
    }

    /// A device was removed or stopped being active. Returns true when it is
    /// the one the default just left, which should pause playback.
    pub fn observe_lost(&mut self, id: &str, now: Instant) -> bool {
        let left = self
            .left
            .as_ref()
            .map(|(old, at)| (old.as_str(), now.saturating_duration_since(*at)));
        let pause = device_loss_pauses(left, id);
        if pause {
            self.left = None;
        }
        pause
    }
}

/// `PBT_POWERSETTINGCHANGE`: a registered power setting changed.
const PBT_POWERSETTINGCHANGE: u32 = 0x8013;

/// Tracks the lid and the console display, and pauses once when closing the
/// lid leaves the system at "lid closed AND display off". The first value seen
/// for each setting is the registration seed and never pauses.
#[derive(Debug, Default)]
pub struct LidDisplayTracker {
    lid_closed: Option<bool>,
    display_off: Option<bool>,
    /// When the lid was last seen to close.
    closed_at: Option<Instant>,
}

impl LidDisplayTracker {
    pub const fn new() -> Self {
        Self {
            lid_closed: None,
            display_off: None,
            closed_at: None,
        }
    }

    fn closed_and_off(&self) -> bool {
        self.lid_closed == Some(true) && self.display_off == Some(true)
    }

    /// Records the lid state. Returns true when this entered "closed and off".
    pub fn observe_lid(&mut self, closed: bool, now: Instant) -> bool {
        let was = self.closed_and_off();
        let before = self.lid_closed.replace(closed);
        if !closed {
            self.closed_at = None;
        } else if before == Some(false) {
            self.closed_at = Some(now);
        }
        before.is_some() && !was && self.closed_and_off()
    }

    /// Records the console display state. Returns true when this entered
    /// "closed and off" just after the lid closed.
    pub fn observe_display(&mut self, off: bool, now: Instant) -> bool {
        let was = self.closed_and_off();
        let seeded = self.display_off.replace(off).is_some();
        let since = self.closed_at.map(|at| now.saturating_duration_since(at));
        seeded && !was && self.closed_and_off() && display_off_pauses(since)
    }
}

#[cfg(windows)]
mod platform {
    use super::{
        pauses_on_power_event, DefaultRenderTracker, Flow, LidDisplayTracker, Role,
        PBT_POWERSETTINGCHANGE,
    };
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use std::sync::mpsc::{channel, Sender};
    use std::sync::{Mutex, MutexGuard, OnceLock};
    use std::time::Instant;
    use tauri::{AppHandle, Emitter};
    use windows::core::{Result as WinResult, GUID, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{HANDLE, PROPERTYKEY};
    use windows::Win32::Media::Audio::{
        eConsole, eMultimedia, eRender, EDataFlow, ERole, IMMDeviceEnumerator,
        IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator, DEVICE_STATE,
        DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, PowerSettingRegisterNotification,
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, POWERBROADCAST_SETTING,
    };
    use windows::Win32::System::SystemServices::{
        GUID_CONSOLE_DISPLAY_STATE, GUID_LIDSWITCH_STATE_CHANGE,
    };
    use windows::Win32::UI::WindowsAndMessaging::DEVICE_NOTIFY_CALLBACK;
    use windows_core::implement;

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static LID_DISPLAY: Mutex<LidDisplayTracker> = Mutex::new(LidDisplayTracker::new());

    fn lid_display() -> MutexGuard<'static, LidDisplayTracker> {
        LID_DISPLAY
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Runs a callback body so a panic cannot unwind into Windows.
    fn guarded(what: &str, body: impl FnOnce()) {
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(body)).is_err() {
            crate::logging::write_native_log(&format!("Panic in {what} callback suppressed"));
        }
    }

    fn emit_pause(reason: &str) {
        let Some(app) = APP.get() else {
            return;
        };
        match app.emit_to(
            crate::auth_popup::MAIN_WINDOW_LABEL,
            "windows-media-control",
            "pause",
        ) {
            // Routine, so only Debug Mode records it; a lost pause is a failure.
            Ok(()) if crate::settings::debug_mode() => {
                crate::logging::write_native_log(&format!("Paused playback: {reason}"))
            }
            Ok(()) => {}
            Err(error) => crate::logging::write_native_log(&format!(
                "Pause for {reason} was not delivered: {error}"
            )),
        }
    }

    unsafe extern "system" fn power_callback(
        _context: *const c_void,
        event: u32,
        _setting: *const c_void,
    ) -> u32 {
        guarded("power", || {
            if pauses_on_power_event(event) {
                emit_pause("system suspend");
            }
        });
        0
    }

    unsafe extern "system" fn setting_callback(
        _context: *const c_void,
        event: u32,
        setting: *const c_void,
    ) -> u32 {
        guarded("power setting", || {
            if event == PBT_POWERSETTINGCHANGE {
                observe_setting(setting);
            }
        });
        0
    }

    /// Reads a `POWERBROADCAST_SETTING` and routes lid and display changes.
    fn observe_setting(setting: *const c_void) {
        if setting.is_null() {
            return;
        }
        let setting = setting.cast::<POWERBROADCAST_SETTING>();
        // Safe to read: Windows fills the header before every callback.
        let (guid, length) = unsafe {
            (
                std::ptr::addr_of!((*setting).PowerSetting).read_unaligned(),
                std::ptr::addr_of!((*setting).DataLength).read_unaligned(),
            )
        };
        if length < 4 {
            return;
        }
        let value = unsafe {
            std::ptr::addr_of!((*setting).Data)
                .cast::<u32>()
                .read_unaligned()
        };
        if guid == GUID_LIDSWITCH_STATE_CHANGE {
            // 0 = closed, 1 = open.
            let pause = lid_display().observe_lid(value == 0, Instant::now());
            if pause {
                emit_pause("lid closed with the display off");
            }
        } else if guid == GUID_CONSOLE_DISPLAY_STATE {
            // 0 = off, 1 = on, 2 = dimmed. Dimmed still counts as on.
            let pause = lid_display().observe_display(value == 0, Instant::now());
            if pause {
                emit_pause("lid closed with the display off");
            }
        }
    }

    fn register_setting(what: &str, guid: &GUID) {
        // Leaked on purpose: Windows keeps the pointer until process exit.
        let params = Box::into_raw(Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
            Callback: Some(setting_callback),
            Context: null_mut(),
        }));
        let mut handle: *mut c_void = null_mut();
        let status = unsafe {
            PowerSettingRegisterNotification(
                guid,
                DEVICE_NOTIFY_CALLBACK,
                HANDLE(params.cast()),
                &mut handle,
            )
        };
        if status.0 != 0 {
            crate::logging::write_native_log(&format!(
                "Unable to register {what} notification (error {})",
                status.0
            ));
        }
    }

    fn register_power() {
        // Leaked on purpose: Windows keeps the pointer until process exit.
        let params = Box::into_raw(Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
            Callback: Some(power_callback),
            Context: null_mut(),
        }));
        let mut handle: *mut c_void = null_mut();
        let status = unsafe {
            PowerRegisterSuspendResumeNotification(
                DEVICE_NOTIFY_CALLBACK,
                HANDLE(params.cast()),
                &mut handle,
            )
        };
        if status.0 != 0 {
            crate::logging::write_native_log(&format!(
                "Unable to register suspend notification (error {})",
                status.0
            ));
        }
    }

    fn flow_of(flow: EDataFlow) -> Flow {
        if flow == eRender {
            Flow::Render
        } else {
            Flow::Other
        }
    }

    fn role_of(role: ERole) -> Role {
        if role == eConsole {
            Role::Console
        } else if role == eMultimedia {
            Role::Multimedia
        } else {
            Role::Other
        }
    }

    /// True while the endpoint exists and is active. Unplugged, disabled, or
    /// removed devices (including a failed lookup) report false.
    fn render_device_active(enumerator: &IMMDeviceEnumerator, id: &str) -> bool {
        let id = HSTRING::from(id);
        unsafe { enumerator.GetDevice(&id) }
            .and_then(|device| unsafe { device.GetState() })
            .is_ok_and(|state| state == DEVICE_STATE_ACTIVE)
    }

    /// What a device callback hands to the watcher thread.
    enum EndpointEvent {
        Default { flow: Flow, role: Role, id: String },
        Lost { id: String },
    }

    /// Copies a callback's device id; null (no device left) reads as empty.
    fn device_id(id: &PCWSTR) -> String {
        if id.is_null() {
            return String::new();
        }
        // SAFETY: a non-null id is a NUL-terminated string that Windows keeps
        // alive for the duration of the callback.
        unsafe { id.to_string() }.unwrap_or_default()
    }

    /// Only forwards events: Microsoft forbids waiting on a lock or releasing
    /// the last reference to a device inside these callbacks.
    #[implement(IMMNotificationClient)]
    struct DeviceNotifier {
        events: Sender<EndpointEvent>,
    }

    impl DeviceNotifier_Impl {
        fn forward(&self, event: impl FnOnce() -> EndpointEvent) {
            guarded("audio device", || {
                // Fails only once the watcher is gone, with nothing to pause.
                let _ = self.events.send(event());
            });
        }
    }

    impl IMMNotificationClient_Impl for DeviceNotifier_Impl {
        fn OnDeviceStateChanged(&self, id: &PCWSTR, state: DEVICE_STATE) -> WinResult<()> {
            if state != DEVICE_STATE_ACTIVE {
                self.forward(|| EndpointEvent::Lost { id: device_id(id) });
            }
            Ok(())
        }

        fn OnDeviceAdded(&self, _id: &PCWSTR) -> WinResult<()> {
            Ok(())
        }

        fn OnDeviceRemoved(&self, id: &PCWSTR) -> WinResult<()> {
            self.forward(|| EndpointEvent::Lost { id: device_id(id) });
            Ok(())
        }

        fn OnDefaultDeviceChanged(
            &self,
            flow: EDataFlow,
            role: ERole,
            id: &PCWSTR,
        ) -> WinResult<()> {
            self.forward(|| EndpointEvent::Default {
                flow: flow_of(flow),
                role: role_of(role),
                id: device_id(id),
            });
            Ok(())
        }

        fn OnPropertyValueChanged(&self, _id: &PCWSTR, _key: &PROPERTYKEY) -> WinResult<()> {
            Ok(())
        }
    }

    fn observe_endpoint(
        enumerator: &IMMDeviceEnumerator,
        tracker: &mut DefaultRenderTracker,
        event: EndpointEvent,
    ) {
        let pause = match event {
            EndpointEvent::Default { flow, role, id } => {
                // Only the device this session was using decides the pause.
                let previous_active = tracker
                    .last_id()
                    .filter(|old| *old != id)
                    .is_none_or(|old| render_device_active(enumerator, old));
                let playing = crate::windows_media::is_playing();
                tracker.observe(playing, flow, role, &id, previous_active, Instant::now())
            }
            EndpointEvent::Lost { id } => tracker.observe_lost(&id, Instant::now()),
        };
        if pause {
            emit_pause("output device removed");
        }
    }

    fn default_render_id(enumerator: &IMMDeviceEnumerator) -> Option<String> {
        unsafe {
            let device = enumerator
                .GetDefaultAudioEndpoint(eRender, eMultimedia)
                .ok()?;
            let id = device.GetId().ok()?;
            let text = id.to_string().ok();
            CoTaskMemFree(Some(id.as_ptr().cast()));
            text
        }
    }

    /// Owns the endpoint enumerator and notifier for the process lifetime.
    /// Returns only on failure.
    fn watch_default_render() -> WinResult<()> {
        // SAFETY: first COM call on this new thread, which never uninitializes.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok()?;
        // SAFETY: COM is initialized on this thread.
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        let mut tracker = DefaultRenderTracker::new();
        if let Some(id) = default_render_id(&enumerator) {
            tracker.seed(&id);
        }
        let (events, received) = channel();
        let client: IMMNotificationClient = DeviceNotifier { events }.into();
        // SAFETY: `client` outlives the registration, because it holds the
        // sender that keeps the loop below running until the process exits.
        unsafe { enumerator.RegisterEndpointNotificationCallback(&client)? };
        for event in received {
            guarded("audio device event", || {
                observe_endpoint(&enumerator, &mut tracker, event)
            });
        }
        Ok(())
    }

    pub fn install(app: &AppHandle) {
        if APP.set(app.clone()).is_err() {
            return;
        }
        register_power();
        register_setting("lid state", &GUID_LIDSWITCH_STATE_CHANGE);
        register_setting("console display state", &GUID_CONSOLE_DISPLAY_STATE);
        let spawned = std::thread::Builder::new()
            .name("arlet-audio-endpoints".into())
            .spawn(|| {
                if let Err(error) = watch_default_render() {
                    crate::logging::write_native_log(&format!(
                        "Unable to watch the default audio output: {error}"
                    ));
                }
            });
        if let Err(error) = spawned {
            crate::logging::write_native_log(&format!(
                "Unable to start the audio output watcher: {error}"
            ));
        }
    }
}

/// Registers the suspend, lid, and audio-output handlers. Call once, after the
/// main window exists. Failures are logged and never stop startup.
#[cfg(windows)]
pub fn install(app: &AppHandle) {
    platform::install(app);
}

#[cfg(not(windows))]
pub fn install(_app: &AppHandle) {}

#[cfg(test)]
mod tests {
    use super::{device_loss_pauses, display_off_pauses, pauses_on_power_event};
    use super::{should_pause_on_default_change, DefaultRenderTracker};
    use super::{Flow, LidDisplayTracker, Role, DEVICE_LOSS_WINDOW, LID_CLOSE_WINDOW};
    use std::time::{Duration, Instant};

    const SECOND: Duration = Duration::from_secs(1);

    // Failure mode: a docked laptop with the lid closed and an external
    // display still on must not pause.
    #[test]
    fn closed_lid_with_display_on_does_not_pause() {
        let now = Instant::now();
        let mut tracker = LidDisplayTracker::new();
        assert!(!tracker.observe_lid(false, now));
        assert!(!tracker.observe_display(false, now));
        assert!(!tracker.observe_lid(true, now));
    }

    // Failure mode: an idle display timeout with the lid open is not a lid
    // close and must not pause.
    #[test]
    fn display_off_with_lid_open_does_not_pause() {
        let now = Instant::now();
        let mut tracker = LidDisplayTracker::new();
        assert!(!tracker.observe_lid(false, now));
        assert!(!tracker.observe_display(false, now));
        assert!(!tracker.observe_display(true, now));
    }

    // Failure mode: the registration-time notifications report current state;
    // reading them as transitions pauses on launch with the lid already shut.
    #[test]
    fn registration_seeds_never_pause() {
        let now = Instant::now();
        let mut tracker = LidDisplayTracker::new();
        assert!(!tracker.observe_lid(true, now));
        assert!(!tracker.observe_display(true, now));
    }

    // Failure mode: a lid closed while the display is already off must pause
    // on entry, and repeated notifications must not pause again.
    #[test]
    fn entering_closed_and_off_pauses_once() {
        let now = Instant::now();
        let mut tracker = LidDisplayTracker::new();
        assert!(!tracker.observe_lid(false, now));
        assert!(!tracker.observe_display(false, now));
        assert!(!tracker.observe_display(true, now));
        assert!(tracker.observe_lid(true, now));
        assert!(!tracker.observe_lid(true, now));
        assert!(!tracker.observe_display(true, now));
    }

    // Failure mode: reopening the lid must re-arm the pause, so the next close
    // pauses again; a display coming back on while closed must not pause.
    #[test]
    fn reopening_rearms_the_pause() {
        let now = Instant::now();
        let mut tracker = LidDisplayTracker::new();
        assert!(!tracker.observe_lid(false, now));
        assert!(!tracker.observe_display(false, now));
        assert!(!tracker.observe_lid(true, now));
        assert!(tracker.observe_display(true, now));
        assert!(!tracker.observe_display(false, now));
        assert!(!tracker.observe_lid(false, now));
        assert!(!tracker.observe_display(true, now));
        assert!(tracker.observe_lid(true, now));
    }

    // Failure mode: a query for permission to sleep, or a resume, is treated
    // as a suspend and pauses playing music for no reason.
    #[test]
    fn only_the_suspend_event_pauses() {
        assert!(pauses_on_power_event(0x0004));
        assert!(!pauses_on_power_event(0x0000)); // PBT_APMQUERYSUSPEND
        assert!(!pauses_on_power_event(0x0007)); // PBT_APMRESUMESUSPEND
        assert!(!pauses_on_power_event(0x0012)); // PBT_APMRESUMEAUTOMATIC
    }

    // Failure modes: capture changes and the communications role pause music;
    // a change while stopped pauses; plugging headphones in pauses while the
    // previous output is still active.
    #[test]
    fn default_change_pauses_only_when_previous_output_is_gone() {
        assert!(should_pause_on_default_change(
            true,
            Flow::Render,
            Role::Console,
            false
        ));
        assert!(should_pause_on_default_change(
            true,
            Flow::Render,
            Role::Multimedia,
            false
        ));
        assert!(!should_pause_on_default_change(
            true,
            Flow::Render,
            Role::Console,
            true
        ));
        assert!(!should_pause_on_default_change(
            false,
            Flow::Render,
            Role::Multimedia,
            false
        ));
        assert!(!should_pause_on_default_change(
            true,
            Flow::Other,
            Role::Multimedia,
            false
        ));
        assert!(!should_pause_on_default_change(
            true,
            Flow::Render,
            Role::Other,
            false
        ));
    }

    // Failure mode: one device change fires once per role and pauses twice.
    #[test]
    fn one_change_pauses_once_across_roles() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("device-a");
        assert!(tracker.observe(true, Flow::Render, Role::Console, "device-b", false, now));
        assert!(!tracker.observe(true, Flow::Render, Role::Multimedia, "device-b", true, now));
    }

    // Failure mode: headphones plugged in change the default while the old
    // speaker is still active; that must not stop playback.
    #[test]
    fn plugging_in_a_new_output_does_not_pause() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("speaker");
        assert!(!tracker.observe(true, Flow::Render, Role::Console, "headphones", true, now));
        assert_eq!(tracker.last_id(), Some("headphones"));
    }

    // Failure mode: a notification for the unchanged device pauses, which
    // would stop playback on a device that is still in use.
    #[test]
    fn same_device_never_pauses() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("device-a");
        assert!(!tracker.observe(true, Flow::Render, Role::Multimedia, "device-a", false, now));
    }

    // Failure mode: a change while stopped is forgotten, so the next
    // notification for that same device pauses playback that just started.
    #[test]
    fn change_while_stopped_is_remembered() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("device-a");
        assert!(!tracker.observe(
            false,
            Flow::Render,
            Role::Multimedia,
            "device-b",
            false,
            now
        ));
        assert!(!tracker.observe(true, Flow::Render, Role::Multimedia, "device-b", true, now));
    }

    // Failure mode: with no startup device known, the first change must not
    // pause on an unknown previous state.
    #[test]
    fn unseeded_first_change_with_active_previous_does_not_pause() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        assert!(!tracker.observe(true, Flow::Render, Role::Console, "device-a", true, now));
    }

    // Failure mode: unplugging the last output reports an empty id and a gone
    // previous device; that is a real change and must pause while playing.
    #[test]
    fn removed_previous_output_pauses_even_with_empty_new_id() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("device-a");
        assert!(tracker.observe(true, Flow::Render, Role::Console, "", false, now));
    }

    // Failure modes: a docked laptop's monitor idling off long after the lid
    // shut pauses; the display following a lid close does not; a lid already
    // shut at startup counts as just closed; a repeated "closed" report
    // restarts the window; a second close finds the window already spent.
    #[test]
    fn only_a_recent_lid_close_explains_a_display_off() {
        assert!(display_off_pauses(Some(Duration::ZERO)));
        assert!(display_off_pauses(Some(LID_CLOSE_WINDOW)));
        assert!(!display_off_pauses(Some(LID_CLOSE_WINDOW + SECOND)));
        assert!(!display_off_pauses(None));
    }

    #[test]
    fn display_idling_off_long_after_the_lid_shut_does_not_pause() {
        let start = Instant::now();
        let later = start + LID_CLOSE_WINDOW + SECOND;
        let mut tracker = LidDisplayTracker::new();
        assert!(!tracker.observe_lid(false, start));
        assert!(!tracker.observe_display(false, start));
        assert!(!tracker.observe_lid(true, start));
        assert!(!tracker.observe_lid(true, later));
        assert!(!tracker.observe_display(true, later));
        // Reopening and shutting it again is a new close.
        assert!(!tracker.observe_display(false, later));
        assert!(!tracker.observe_lid(false, later));
        assert!(!tracker.observe_lid(true, later));
        assert!(tracker.observe_display(true, later + SECOND));
    }

    #[test]
    fn lid_shut_at_startup_has_no_recent_close() {
        let now = Instant::now();
        let mut tracker = LidDisplayTracker::new();
        assert!(!tracker.observe_lid(true, now));
        assert!(!tracker.observe_display(false, now));
        assert!(!tracker.observe_display(true, now));
    }

    // Failure modes: Windows names the new default before it deactivates the
    // unplugged one and nothing pauses; a default switched by hand pauses; a
    // device unplugged long after that switch pauses; some other device going
    // away pauses; the second role or a repeated report pauses twice or
    // forgets the device that was left; a switch made while stopped pauses.
    #[test]
    fn only_the_device_just_left_pauses_when_it_goes_away() {
        assert!(device_loss_pauses(Some(("a", Duration::ZERO)), "a"));
        assert!(device_loss_pauses(Some(("a", DEVICE_LOSS_WINDOW)), "a"));
        assert!(!device_loss_pauses(
            Some(("a", DEVICE_LOSS_WINDOW + SECOND)),
            "a"
        ));
        assert!(!device_loss_pauses(Some(("a", Duration::ZERO)), "b"));
        assert!(!device_loss_pauses(None, "a"));
    }

    #[test]
    fn unplugging_reported_after_the_default_change_pauses_once() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("headphones");
        assert!(!tracker.observe(true, Flow::Render, Role::Console, "speaker", true, now));
        assert!(!tracker.observe(true, Flow::Render, Role::Multimedia, "speaker", true, now));
        assert!(tracker.observe_lost("headphones", now + SECOND));
        assert!(!tracker.observe_lost("headphones", now + SECOND));
    }

    #[test]
    fn switching_the_default_by_hand_does_not_pause() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("speaker");
        assert!(!tracker.observe(true, Flow::Render, Role::Console, "headphones", true, now));
        assert!(!tracker.observe_lost("microphone", now));
        assert!(!tracker.observe_lost("speaker", now + DEVICE_LOSS_WINDOW + SECOND));
        assert!(!tracker.observe(false, Flow::Render, Role::Console, "speaker", true, now));
        assert!(!tracker.observe_lost("headphones", now));
    }

    #[test]
    fn deactivation_reported_first_still_pauses_once() {
        let now = Instant::now();
        let mut tracker = DefaultRenderTracker::new();
        tracker.seed("headphones");
        assert!(!tracker.observe_lost("headphones", now));
        assert!(tracker.observe(true, Flow::Render, Role::Console, "speaker", false, now));
        assert!(!tracker.observe_lost("headphones", now));
    }
}
