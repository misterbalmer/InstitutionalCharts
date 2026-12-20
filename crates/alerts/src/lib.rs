//! Price-alert evaluation, free of I/O.
//!
//! Prices arrive as MOVEMENTS: the range of prices that traded since the previous
//! observation of the same instrument. A live 1-minute candle update yields the previous
//! price, the new close, and any new high or low the candle made in between, so a spike that
//! reverses between two updates is still seen. Each instrument keeps its alert levels sorted,
//! and an update visits only the levels inside the traded range (binary search), so the
//! cost of a tick does not grow with the number of alerts elsewhere.
//!
//! Semantics, with `p0` the price before the movement and `[lo, hi]` the traded range:
//! - crossing up at `L`:   `p0 < L` and `hi >= L`
//! - crossing down at `L`: `p0 > L` and `lo <= L`
//! - crossing:             either of the above
//!
//! A one-time alert disables itself when it fires. A recurring alert fires again only after
//! the price has been back on the starting side (that is implied by `p0 < L` / `p0 > L`) and
//! its cooldown has elapsed, which stops a price oscillating on the level from flooding
//! notifications.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Condition {
    Crossing,
    CrossingUp,
    CrossingDown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Frequency {
    Once,
    Recurring,
}

/// Instruments are identified the same way everywhere: `venue-id:symbol`.
pub type InstrumentKey = String;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub id: i64,
    pub instrument: InstrumentKey,
    pub condition: Condition,
    pub price: f64,
    pub frequency: Frequency,
    /// Minimum time between two triggers of a recurring alert.
    pub cooldown_ms: i64,
    pub enabled: bool,
    pub sound: bool,
    pub note: String,
    pub created_at: i64,
    pub last_triggered_at: Option<i64>,
    pub trigger_count: i64,
}

/// What traded since the previous observation.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Movement {
    /// The price before this movement (the previous observation's last price).
    pub from: f64,
    pub lo: f64,
    pub hi: f64,
    /// The price after it.
    pub to: f64,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    Up,
    Down,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trigger {
    pub alert_id: i64,
    pub instrument: InstrumentKey,
    pub condition: Condition,
    pub level: f64,
    pub direction: Direction,
    /// The price after the movement that crossed.
    pub price: f64,
    pub at: i64,
    /// Detected after the fact (from candles that closed while the app was not watching).
    pub late: bool,
    /// The alert is now disabled (one-time).
    pub disabled: bool,
}

#[derive(Default)]
struct Book {
    /// (level, alert id), sorted by level.
    levels: Vec<(f64, i64)>,
}

impl Book {
    fn insert(&mut self, level: f64, id: i64) {
        let i = self.levels.partition_point(|(p, _)| *p < level);
        self.levels.insert(i, (level, id));
    }
    fn remove(&mut self, level: f64, id: i64) {
        let start = self.levels.partition_point(|(p, _)| *p < level);
        if let Some(off) = self.levels[start..]
            .iter()
            .take_while(|(p, _)| *p == level)
            .position(|(_, i)| *i == id)
        {
            self.levels.remove(start + off);
        }
    }
    /// Alert ids with a level in the closed interval [lo, hi].
    fn within(&self, lo: f64, hi: f64) -> &[(f64, i64)] {
        let a = self.levels.partition_point(|(p, _)| *p < lo);
        let b = self.levels.partition_point(|(p, _)| *p <= hi);
        &self.levels[a..b.max(a)]
    }
}

#[derive(Default)]
pub struct Engine {
    alerts: HashMap<i64, Alert>,
    books: HashMap<InstrumentKey, Book>,
    /// Last observed price per instrument.
    last: HashMap<InstrumentKey, f64>,
}

impl Engine {
    pub fn new() -> Engine {
        Engine::default()
    }

    /// Add or replace an alert. Only enabled alerts are indexed.
    pub fn upsert(&mut self, alert: Alert) {
        self.remove(alert.id);
        if alert.enabled && alert.price.is_finite() {
            self.books
                .entry(alert.instrument.clone())
                .or_default()
                .insert(alert.price, alert.id);
        }
        self.alerts.insert(alert.id, alert);
    }

    pub fn remove(&mut self, id: i64) -> Option<Alert> {
        let old = self.alerts.remove(&id)?;
        if let Some(book) = self.books.get_mut(&old.instrument) {
            book.remove(old.price, id);
            if book.levels.is_empty() {
                self.books.remove(&old.instrument);
            }
        }
        Some(old)
    }

    pub fn get(&self, id: i64) -> Option<&Alert> {
        self.alerts.get(&id)
    }

    pub fn alerts(&self) -> impl Iterator<Item = &Alert> {
        self.alerts.values()
    }

    /// Instruments with at least one enabled alert: the ones that need a price feed.
    pub fn watched(&self) -> impl Iterator<Item = &InstrumentKey> {
        self.books.keys()
    }

    pub fn last_price(&self, instrument: &str) -> Option<f64> {
        self.last.get(instrument).copied()
    }

    /// Drop the reference price: the next observation only seeds. For an instrument that
    /// stopped being watched — its old price says nothing about the time in between.
    pub fn forget(&mut self, instrument: &str) {
        self.last.remove(instrument);
    }

    /// Seed the reference price without evaluating (the first observation of an instrument,
    /// or a price restored from disk).
    pub fn seed(&mut self, instrument: &str, price: f64) {
        if price.is_finite() {
            self.last.insert(instrument.to_string(), price);
        }
    }

    /// An observation of a live candle: `prev` is the same candle's previous update (if any;
    /// a new candle has none), so only highs and lows it had not reached before count.
    pub fn observe_candle(
        &mut self,
        instrument: &str,
        prev: Option<(f64, f64)>,
        high: f64,
        low: f64,
        close: f64,
        at: i64,
    ) -> Vec<Trigger> {
        let Some(&from) = self.last.get(instrument) else {
            self.seed(instrument, close);
            return vec![];
        };
        let mut lo = from.min(close);
        let mut hi = from.max(close);
        match prev {
            Some((prev_high, prev_low)) => {
                if high > prev_high {
                    hi = hi.max(high);
                }
                if low < prev_low {
                    lo = lo.min(low);
                }
            }
            None => {
                hi = hi.max(high);
                lo = lo.min(low);
            }
        }
        self.apply(
            instrument,
            Movement {
                from,
                lo,
                hi,
                to: close,
                at,
            },
            false,
        )
    }

    /// Evaluate one movement, update the reference price and the alerts that fired.
    pub fn apply(&mut self, instrument: &str, m: Movement, late: bool) -> Vec<Trigger> {
        if !(m.from.is_finite() && m.lo.is_finite() && m.hi.is_finite() && m.to.is_finite())
            || m.lo > m.hi
        {
            return vec![];
        }
        self.last.insert(instrument.to_string(), m.to);
        let Some(book) = self.books.get(instrument) else {
            return vec![];
        };
        let mut fired = Vec::new();
        for &(level, id) in book.within(m.lo, m.hi) {
            let Some(a) = self.alerts.get(&id) else {
                continue;
            };
            let direction = if m.from < level && m.hi >= level {
                Direction::Up
            } else if m.from > level && m.lo <= level {
                Direction::Down
            } else {
                continue;
            };
            let wanted = match a.condition {
                Condition::Crossing => true,
                Condition::CrossingUp => direction == Direction::Up,
                Condition::CrossingDown => direction == Direction::Down,
            };
            if !wanted {
                continue;
            }
            if a.frequency == Frequency::Recurring
                && a.last_triggered_at
                    .is_some_and(|t| m.at - t < a.cooldown_ms)
            {
                continue;
            }
            fired.push((id, level, direction));
        }
        let mut out = Vec::with_capacity(fired.len());
        for (id, level, direction) in fired {
            let Some(a) = self.alerts.get_mut(&id) else {
                continue;
            };
            a.last_triggered_at = Some(m.at);
            a.trigger_count += 1;
            let disabled = a.frequency == Frequency::Once;
            let condition = a.condition;
            if disabled {
                a.enabled = false;
                if let Some(book) = self.books.get_mut(instrument) {
                    book.remove(level, id);
                    if book.levels.is_empty() {
                        self.books.remove(instrument);
                    }
                }
            }
            out.push(Trigger {
                alert_id: id,
                instrument: instrument.to_string(),
                condition,
                level,
                direction,
                price: m.to,
                at: m.at,
                late,
                disabled,
            });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alert(id: i64, cond: Condition, price: f64, freq: Frequency) -> Alert {
        Alert {
            id,
            instrument: "binance_spot:BTCUSDT".into(),
            condition: cond,
            price,
            frequency: freq,
            cooldown_ms: 0,
            enabled: true,
            sound: false,
            note: String::new(),
            created_at: 0,
            last_triggered_at: None,
            trigger_count: 0,
        }
    }
    const I: &str = "binance_spot:BTCUSDT";

    #[test]
    fn first_observation_only_seeds() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::Crossing, 100.0, Frequency::Once));
        assert!(e.observe_candle(I, None, 200.0, 50.0, 150.0, 1).is_empty());
        assert_eq!(e.last_price(I), Some(150.0));
    }

    #[test]
    fn directions() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::CrossingUp, 100.0, Frequency::Recurring));
        e.upsert(alert(
            2,
            Condition::CrossingDown,
            100.0,
            Frequency::Recurring,
        ));
        e.upsert(alert(3, Condition::Crossing, 100.0, Frequency::Recurring));
        e.seed(I, 99.0);
        let t = e.observe_candle(I, None, 101.0, 98.0, 101.0, 1);
        let ids: Vec<i64> = t.iter().map(|t| t.alert_id).collect();
        assert!(ids.contains(&1) && ids.contains(&3) && !ids.contains(&2));
        assert!(t.iter().all(|t| t.direction == Direction::Up));
        let t = e.observe_candle(I, Some((101.0, 98.0)), 101.0, 98.0, 99.5, 2);
        let ids: Vec<i64> = t.iter().map(|t| t.alert_id).collect();
        assert!(ids.contains(&2) && ids.contains(&3) && !ids.contains(&1));
    }

    #[test]
    fn touching_counts_and_resting_on_the_level_does_not_refire() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::CrossingUp, 100.0, Frequency::Recurring));
        e.seed(I, 99.0);
        assert_eq!(e.observe_candle(I, None, 100.0, 99.0, 100.0, 1).len(), 1);
        // From exactly the level, staying on it: no crossing.
        assert!(e
            .observe_candle(I, Some((100.0, 99.0)), 100.0, 99.0, 100.0, 2)
            .is_empty());
        // Moving up from the level is not a crossing either; it must come from below.
        assert!(e
            .observe_candle(I, Some((100.0, 99.0)), 102.0, 99.0, 102.0, 3)
            .is_empty());
    }

    #[test]
    fn intra_update_spike_is_caught() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::CrossingUp, 105.0, Frequency::Once));
        e.seed(I, 100.0);
        // Same candle: previous update high 101; this update's high is 106 though the close
        // came back to 101.
        let t = e.observe_candle(I, Some((101.0, 99.0)), 106.0, 99.0, 101.0, 5);
        assert_eq!(t.len(), 1);
        assert!(t[0].disabled);
        assert!(!e.get(1).unwrap().enabled);
        // A one-time alert never fires again.
        e.seed(I, 100.0);
        assert!(e.observe_candle(I, None, 110.0, 99.0, 108.0, 6).is_empty());
    }

    #[test]
    fn old_extremes_of_the_same_candle_are_not_replayed() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::CrossingUp, 105.0, Frequency::Recurring));
        e.seed(I, 100.0);
        assert_eq!(
            e.observe_candle(I, Some((100.0, 99.0)), 106.0, 99.0, 104.0, 1)
                .len(),
            1
        );
        // Same candle, high unchanged at 106, price below: nothing new traded at 105.
        assert!(e
            .observe_candle(I, Some((106.0, 99.0)), 106.0, 99.0, 103.0, 2)
            .is_empty());
        // It goes back above: a second crossing.
        assert_eq!(
            e.observe_candle(I, Some((106.0, 99.0)), 106.0, 99.0, 105.5, 3)
                .len(),
            1
        );
    }

    #[test]
    fn gap_between_candles_is_a_crossing() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::CrossingDown, 100.0, Frequency::Once));
        e.seed(I, 101.0);
        // New candle opening below the level.
        assert_eq!(e.observe_candle(I, None, 99.5, 99.0, 99.2, 60_000).len(), 1);
    }

    #[test]
    fn cooldown_limits_recurring() {
        let mut e = Engine::new();
        let mut a = alert(1, Condition::Crossing, 100.0, Frequency::Recurring);
        a.cooldown_ms = 60_000;
        e.upsert(a);
        e.seed(I, 99.0);
        assert_eq!(
            e.observe_candle(I, None, 101.0, 99.0, 101.0, 1_000).len(),
            1
        );
        assert!(e
            .observe_candle(I, None, 101.0, 99.0, 99.0, 30_000)
            .is_empty());
        assert_eq!(
            e.observe_candle(I, None, 101.0, 99.0, 101.0, 62_000).len(),
            1
        );
        assert_eq!(e.get(1).unwrap().trigger_count, 2);
    }

    #[test]
    fn disabled_and_removed_alerts_are_not_indexed() {
        let mut e = Engine::new();
        let mut a = alert(1, Condition::Crossing, 100.0, Frequency::Once);
        a.enabled = false;
        e.upsert(a);
        assert_eq!(e.watched().count(), 0);
        e.upsert(alert(2, Condition::Crossing, 100.0, Frequency::Once));
        assert_eq!(e.watched().count(), 1);
        e.remove(2);
        assert_eq!(e.watched().count(), 0);
        e.seed(I, 99.0);
        assert!(e.observe_candle(I, None, 101.0, 99.0, 101.0, 1).is_empty());
    }

    #[test]
    fn editing_a_level_moves_it() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::Crossing, 100.0, Frequency::Recurring));
        let mut a = e.get(1).unwrap().clone();
        a.price = 200.0;
        e.upsert(a);
        e.seed(I, 99.0);
        assert!(e.observe_candle(I, None, 101.0, 99.0, 101.0, 1).is_empty());
        assert_eq!(e.observe_candle(I, None, 201.0, 101.0, 201.0, 2).len(), 1);
    }

    #[test]
    fn other_instruments_are_untouched() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::Crossing, 100.0, Frequency::Once));
        e.seed("okx_spot:BTC-USDT", 99.0);
        assert!(e
            .observe_candle("okx_spot:BTC-USDT", None, 101.0, 99.0, 101.0, 1)
            .is_empty());
        assert!(e.get(1).unwrap().enabled);
    }

    #[test]
    fn non_finite_input_is_ignored() {
        let mut e = Engine::new();
        e.upsert(alert(1, Condition::Crossing, 100.0, Frequency::Once));
        e.seed(I, 99.0);
        assert!(e
            .apply(
                I,
                Movement {
                    from: 99.0,
                    lo: f64::NAN,
                    hi: 101.0,
                    to: 101.0,
                    at: 1
                },
                false
            )
            .is_empty());
        assert_eq!(e.last_price(I), Some(99.0));
    }

    #[test]
    fn tick_cost_is_independent_of_alerts_elsewhere() {
        let mut e = Engine::new();
        for i in 0..200_000 {
            let mut a = alert(
                i,
                Condition::Crossing,
                1_000.0 + (i % 2_000) as f64,
                Frequency::Recurring,
            );
            a.instrument = format!("v:{}", i % 1_000);
            e.upsert(a);
        }
        let key = "v:3".to_string();
        e.seed(&key, 1_500.5);
        let t0 = std::time::Instant::now();
        let mut p: f64 = 1_500.5;
        for k in 0..200_000 {
            // A random-walk-like wiggle of a few units: realistic minute-to-minute moves.
            let next = p + (((k * 7919) % 11) as f64 - 5.0) * 0.1;
            e.observe_candle(&key, None, p.max(next), p.min(next), next, k as i64);
            p = next;
        }
        let per_tick = t0.elapsed() / 200_000;
        eprintln!("200k alerts on 1000 instruments: {per_tick:?} per tick");
        assert!(
            per_tick < std::time::Duration::from_micros(200),
            "{per_tick:?} per tick"
        );
    }

    #[test]
    fn scales_to_many_alerts() {
        let mut e = Engine::new();
        for i in 0..100_000 {
            let mut a = alert(
                i,
                Condition::Crossing,
                1_000.0 + i as f64 * 0.01,
                Frequency::Recurring,
            );
            a.instrument = format!("v:{}", i % 100);
            e.upsert(a);
        }
        let key = "v:7".to_string();
        e.seed(&key, 1_000.0);
        let t0 = std::time::Instant::now();
        let mut fired = 0;
        let mut p: f64 = 1_000.0;
        for k in 0..100_000 {
            let next = 1_000.0 + ((k * 37) % 1_000) as f64;
            fired += e
                .observe_candle(&key, None, p.max(next), p.min(next), next, k as i64 * 1000)
                .len();
            p = next;
        }
        let per_tick = t0.elapsed() / 100_000;
        assert!(fired > 0);
        eprintln!("100k alerts: {fired} triggers over 100k ticks, {per_tick:?} per tick");
        // Generous bound for slow debug CI machines; release is far below.
        assert!(
            per_tick < std::time::Duration::from_millis(1),
            "{per_tick:?} per tick"
        );
    }
}
