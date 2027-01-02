//! Decides what the connector's state means and whether to start it. No I/O, so every rule is testable.

/// Windows retries a crashed task after one minute; waiting longer avoids racing it.
pub const START_AFTER_STOPPED_SECONDS: u64 = 150;
/// A healthy connector logs at least about once a minute.
pub const STUCK_AFTER_SILENT_SECONDS: u64 = 300;
pub const MAX_STARTS_PER_HOUR: usize = 3;
/// A longer gap between checks means the PC slept, so older readings say nothing.
const SLEEP_GAP_SECONDS: u64 = 90;

#[derive(Debug, Clone, PartialEq)]
pub enum Observation {
    Running { last_log_age_seconds: Option<u64> },
    Stopped,
    /// Harborwall disables the task during updates and uninstalls.
    SwitchedOff,
    Unreadable(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Health {
    Working,
    Stuck { minutes: u64 },
    LogUnreadable,
    Stopped,
    GaveUp,
    SwitchedOff,
    Unknown(String),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Action {
    Nothing,
    Start,
}

#[derive(Default)]
pub struct Watch {
    last_check: Option<u64>,
    stopped_since: Option<u64>,
    running_since: Option<u64>,
    starts: Vec<u64>,
}

impl Watch {
    pub fn check(&mut self, now: u64, seen: Observation) -> (Health, Action) {
        if self.last_check.is_some_and(|last| now.saturating_sub(last) > SLEEP_GAP_SECONDS) {
            self.stopped_since = None;
            self.running_since = None;
        }
        self.last_check = Some(now);
        if seen != Observation::Stopped {
            self.stopped_since = None;
        }
        if !matches!(seen, Observation::Running { .. }) {
            self.running_since = None;
        }
        match seen {
            Observation::Running { last_log_age_seconds } => {
                let running_for = now - *self.running_since.get_or_insert(now);
                match last_log_age_seconds {
                    None => (Health::LogUnreadable, Action::Nothing),
                    Some(age) if age.min(running_for) >= STUCK_AFTER_SILENT_SECONDS => {
                        (Health::Stuck { minutes: age / 60 }, Action::Nothing)
                    }
                    Some(_) => (Health::Working, Action::Nothing),
                }
            }
            Observation::Stopped => {
                let stopped_for = now - *self.stopped_since.get_or_insert(now);
                if stopped_for < START_AFTER_STOPPED_SECONDS {
                    return (Health::Stopped, Action::Nothing);
                }
                self.starts.retain(|start| now - start < 3600);
                if self.starts.len() >= MAX_STARTS_PER_HOUR {
                    return (Health::GaveUp, Action::Nothing);
                }
                self.starts.push(now);
                self.stopped_since = None;
                (Health::Stopped, Action::Start)
            }
            Observation::SwitchedOff => (Health::SwitchedOff, Action::Nothing),
            Observation::Unreadable(reason) => (Health::Unknown(reason), Action::Nothing),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(watch: &mut Watch, from: u64, to: u64, seen: &Observation) -> Vec<(u64, Health, Action)> {
        (from..=to).step_by(10).map(|now| { let (health, action) = watch.check(now, seen.clone()); (now, health, action) }).collect()
    }
    fn starts(results: &[(u64, Health, Action)]) -> Vec<u64> {
        results.iter().filter(|(_, _, action)| *action == Action::Start).map(|(now, _, _)| *now).collect()
    }

    #[test]
    fn starts_a_stopped_connector_only_after_windows_had_its_turn() {
        assert_eq!(starts(&run(&mut Watch::default(), 0, 200, &Observation::Stopped)), vec![150]);
    }
    #[test]
    fn leaves_a_switched_off_connector_alone() {
        let results = run(&mut Watch::default(), 0, 7200, &Observation::SwitchedOff);
        assert!(results.iter().all(|(_, health, action)| *health == Health::SwitchedOff && *action == Action::Nothing));
    }
    #[test]
    fn stops_trying_after_three_starts_in_an_hour() {
        let results = run(&mut Watch::default(), 0, 2000, &Observation::Stopped);
        assert_eq!(starts(&results).len(), 3);
        assert_eq!(results.last().unwrap().1, Health::GaveUp);
    }
    #[test]
    fn a_silent_connector_is_reported_but_never_restarted_by_itself() {
        let mut watch = Watch::default();
        let results = run(&mut watch, 0, 400, &Observation::Running { last_log_age_seconds: Some(900) });
        assert_eq!(results[0].1, Health::Working);
        assert_eq!(results.last().unwrap().1, Health::Stuck { minutes: 15 });
        assert!(starts(&results).is_empty());
    }
    #[test]
    fn waking_from_sleep_starts_the_wait_again() {
        let mut watch = Watch::default();
        run(&mut watch, 0, 100, &Observation::Stopped);
        assert_eq!(watch.check(9000, Observation::Stopped), (Health::Stopped, Action::Nothing));
    }
    #[test]
    fn a_failed_read_is_never_shown_as_working() {
        let mut watch = Watch::default();
        assert_eq!(watch.check(0, Observation::Unreadable("denied".into())).0, Health::Unknown("denied".into()));
        assert_eq!(watch.check(10, Observation::Running { last_log_age_seconds: None }).0, Health::LogUnreadable);
    }
}
