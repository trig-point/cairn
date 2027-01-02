//! Reads and controls the connector's scheduled task through Windows directly, without starting any program.
use crate::policy::Observation;
use std::{fs::File, io::{Read, Seek, SeekFrom}, path::Path, thread::sleep, time::{Duration, Instant}};
use windows::{core::{Result, BSTR}, Win32::{Foundation::E_FAIL, System::{Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED}, TaskScheduler::{IRegisteredTask, ITaskService, TaskScheduler, TASK_STATE_DISABLED, TASK_STATE_QUEUED, TASK_STATE_RUNNING}, Variant::VARIANT}}};

const LOG_TAIL_BYTES: u64 = 65_536;
const LOG_LINE_START: &str = "cairn-connector: ";
const STOP_LIMIT: Duration = Duration::from_secs(30);

/// Call once on the thread that uses this module.
pub fn prepare_thread() -> Result<()> {
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }
}

fn task(name: &str) -> Result<IRegisteredTask> {
    unsafe {
        let service: ITaskService = CoCreateInstance(&TaskScheduler, None, CLSCTX_INPROC_SERVER)?;
        let nothing = VARIANT::default();
        service.Connect(&nothing, &nothing, &nothing, &nothing)?;
        service.GetFolder(&BSTR::from("\\"))?.GetTask(&BSTR::from(name))
    }
}

pub fn observe(name: &str, log: &Path) -> Observation {
    let state = task(name).and_then(|task| unsafe { task.State() });
    match state {
        Err(error) => Observation::Unreadable(error.message()),
        Ok(TASK_STATE_DISABLED) => Observation::SwitchedOff,
        Ok(TASK_STATE_RUNNING) | Ok(TASK_STATE_QUEUED) => Observation::Running { last_log_age_seconds: last_log_age(log) },
        Ok(_) => Observation::Stopped,
    }
}

pub fn start(name: &str) -> Result<()> {
    unsafe { task(name)?.Run(&VARIANT::default()).map(|_| ()) }
}

/// Same order as Harborwall's own restart: stop, wait until it has stopped, then start.
pub fn restart(name: &str) -> Result<()> {
    unsafe {
        let task = task(name)?;
        if task.State()? == TASK_STATE_DISABLED {
            return Err(windows::core::Error::new(E_FAIL, "The connector is switched off, maybe for an update"));
        }
        if task.State()? == TASK_STATE_RUNNING {
            task.Stop(0)?;
            let began = Instant::now();
            while task.State()? == TASK_STATE_RUNNING {
                if began.elapsed() > STOP_LIMIT {
                    return Err(windows::core::Error::new(E_FAIL, "The connector did not stop"));
                }
                sleep(Duration::from_millis(100));
            }
        }
        task.Run(&VARIANT::default()).map(|_| ())
    }
}

fn last_log_age(path: &Path) -> Option<u64> {
    let mut file = File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(LOG_TAIL_BYTES))).ok()?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail).ok()?;
    let written = last_time(&String::from_utf8_lossy(&tail))?;
    Some((chrono::Utc::now() - written).num_seconds().max(0) as u64)
}

fn last_time(tail: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    tail.lines().rev().find_map(|line| {
        let stamp = line.strip_prefix(LOG_LINE_START)?.split(' ').next()?;
        chrono::DateTime::parse_from_rfc3339(stamp).ok().map(|time| time.to_utc())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_newest_time_past_lines_without_one() {
        let tail = "cut off line\ncairn-connector: 2027-01-01T10:00:00.000Z first\ncairn-connector: 2027-01-01T10:05:00.000Z second\n    at stack line\n";
        assert_eq!(last_time(tail).unwrap().to_rfc3339(), "2027-01-01T10:05:00+00:00");
    }
    #[test]
    fn no_time_is_not_a_time() {
        assert_eq!(last_time("nothing here\n"), None);
        assert_eq!(last_time(""), None);
    }
    #[test]
    fn a_task_that_does_not_exist_is_unreadable() {
        prepare_thread().unwrap();
        assert!(matches!(observe("harborwall-shell-no-such-task", Path::new("missing.log")), Observation::Unreadable(_)));
    }
    /// Needs a throwaway task: TEST_TASK names one that runs for a few minutes.
    #[test]
    #[ignore]
    fn controls_a_real_task() {
        prepare_thread().unwrap();
        let name = std::env::var("TEST_TASK").unwrap();
        assert!(name.starts_with("harborwall-shell-test"), "never run this on a real service");
        let log = Path::new("missing.log");
        let running = Observation::Running { last_log_age_seconds: None };
        assert_eq!(observe(&name, log), Observation::Stopped);
        start(&name).unwrap();
        sleep(Duration::from_secs(2));
        assert_eq!(observe(&name, log), running);
        let instance = |name: &str| unsafe { task(name).unwrap().GetInstances(0).unwrap().get_Item(&VARIANT::from(1)).unwrap().EnginePID().unwrap() };
        let before = instance(&name);
        restart(&name).unwrap();
        sleep(Duration::from_secs(2));
        assert_eq!(observe(&name, log), running);
        assert_ne!(instance(&name), before);
        unsafe { task(&name).unwrap().Stop(0).unwrap(); task(&name).unwrap().SetEnabled(false.into()).unwrap(); }
        sleep(Duration::from_secs(1));
        assert_eq!(observe(&name, log), Observation::SwitchedOff);
        assert!(restart(&name).is_err());
        assert_eq!(observe(&name, log), Observation::SwitchedOff);
    }
}
