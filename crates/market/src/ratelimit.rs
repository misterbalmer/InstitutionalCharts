//! Client-side request budgets. Every REST call takes a permit from the gate of the limit
//! it counts against BEFORE it is sent, so the app stays inside each exchange's documented
//! limits by construction instead of discovering them through 429s.
//!
//! A gate combines:
//! - sliding windows of weighted requests (`capacity` weight per `period`);
//! - a cap on concurrent requests;
//! - a pause (from a 429 / `Retry-After`, or from a used-weight header nearing the limit)
//!   during which no new request starts;
//! - a ban latch (418 / 403) that fails requests fast instead of extending the ban.

use crate::error::MarketError;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};
use tokio::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug)]
pub struct Window {
    pub period: Duration,
    pub capacity: u32,
}

impl Window {
    pub const fn new(capacity: u32, period_ms: u64) -> Self {
        Window {
            period: Duration::from_millis(period_ms),
            capacity,
        }
    }
}

#[derive(Debug)]
struct State {
    windows: Vec<(Window, VecDeque<(Instant, u32)>)>,
    paused_until: Option<Instant>,
    banned_until: Option<Instant>,
}

/// Counters for the diagnostics panel and the verification reports.
#[derive(Debug, Default)]
pub struct GateStats {
    pub requests: AtomicU64,
    pub weight: AtomicU64,
    pub throttled_waits: AtomicU64,
    pub rate_limited: AtomicU64,
}

pub struct Gate {
    pub name: &'static str,
    state: Mutex<State>,
    /// Serializes waiters so permits are granted in arrival order (no starvation).
    queue: AsyncMutex<()>,
    concurrency: Arc<Semaphore>,
    pub stats: GateStats,
}

/// Held while the request is in flight.
pub struct Permit {
    _slot: OwnedSemaphorePermit,
}

impl Gate {
    pub fn new(name: &'static str, windows: &[Window], max_concurrent: usize) -> Arc<Gate> {
        Arc::new(Gate {
            name,
            state: Mutex::new(State {
                windows: windows.iter().map(|w| (*w, VecDeque::new())).collect(),
                paused_until: None,
                banned_until: None,
            }),
            queue: AsyncMutex::new(()),
            concurrency: Arc::new(Semaphore::new(max_concurrent)),
            stats: GateStats::default(),
        })
    }

    /// Wait for room for a request of `weight`, then charge it. Fails fast while banned,
    /// and gives up when `cancel` fires (the chart that asked moved on).
    pub async fn acquire(
        &self,
        weight: u32,
        cancel: &CancellationToken,
    ) -> Result<Permit, MarketError> {
        let _turn = tokio::select! {
            guard = self.queue.lock() => guard,
            _ = cancel.cancelled() => return Err(MarketError::Cancelled),
        };
        let mut waited = false;
        loop {
            let wait = {
                let mut st = self.state.lock().unwrap();
                let now = Instant::now();
                if let Some(until) = st.banned_until {
                    if now < until {
                        return Err(MarketError::Banned {
                            exchange: self.name.to_string(),
                            retry_after_ms: (until - now).as_millis() as u64,
                        });
                    }
                    st.banned_until = None;
                }
                let mut wait = Duration::ZERO;
                if let Some(until) = st.paused_until {
                    if now < until {
                        wait = until - now;
                    } else {
                        st.paused_until = None;
                    }
                }
                for (w, events) in st.windows.iter_mut() {
                    while let Some(&(t, _)) = events.front() {
                        if now.duration_since(t) >= w.period {
                            events.pop_front();
                        } else {
                            break;
                        }
                    }
                    let used: u32 = events.iter().map(|(_, wt)| *wt).sum();
                    // A request heavier than the whole window still goes out once the
                    // window is empty, rather than never.
                    if used > 0 && used + weight > w.capacity {
                        // Wait until enough of the oldest weight expires.
                        let mut freed = 0u32;
                        for &(t, wt) in events.iter() {
                            freed += wt;
                            if used - freed + weight <= w.capacity {
                                wait = wait.max(w.period.saturating_sub(now.duration_since(t)));
                                break;
                            }
                        }
                    }
                }
                if wait.is_zero() {
                    for (_, events) in st.windows.iter_mut() {
                        events.push_back((now, weight));
                    }
                    None
                } else {
                    Some(wait)
                }
            };
            match wait {
                None => break,
                Some(d) => {
                    if !waited {
                        waited = true;
                        self.stats.throttled_waits.fetch_add(1, Ordering::Relaxed);
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(d + Duration::from_millis(5)) => {}
                        _ = cancel.cancelled() => return Err(MarketError::Cancelled),
                    }
                }
            }
        }
        let slot = tokio::select! {
            p = self.concurrency.clone().acquire_owned() => p.expect("gate semaphore closed"),
            _ = cancel.cancelled() => return Err(MarketError::Cancelled),
        };
        self.stats.requests.fetch_add(1, Ordering::Relaxed);
        self.stats
            .weight
            .fetch_add(weight as u64, Ordering::Relaxed);
        Ok(Permit { _slot: slot })
    }

    /// Charge weight discovered only after the response (a size-dependent cost).
    pub fn charge_extra(&self, weight: u32) {
        if weight == 0 {
            return;
        }
        let mut st = self.state.lock().unwrap();
        let now = Instant::now();
        for (_, events) in st.windows.iter_mut() {
            events.push_back((now, weight));
        }
        self.stats
            .weight
            .fetch_add(weight as u64, Ordering::Relaxed);
    }

    /// Stop starting requests for `d` (a 429, or a used-weight header close to the cap).
    pub fn pause_for(&self, d: Duration) {
        let mut st = self.state.lock().unwrap();
        let until = Instant::now() + d;
        st.paused_until = Some(st.paused_until.map_or(until, |u| u.max(until)));
    }

    pub fn note_rate_limited(&self, d: Duration) {
        self.stats.rate_limited.fetch_add(1, Ordering::Relaxed);
        self.pause_for(d);
    }

    pub fn ban_for(&self, d: Duration) {
        let mut st = self.state.lock().unwrap();
        let until = Instant::now() + d;
        st.banned_until = Some(st.banned_until.map_or(until, |u| u.max(until)));
    }

    /// Remaining pause/ban, for status display.
    pub fn blocked_for(&self) -> Option<Duration> {
        let st = self.state.lock().unwrap();
        let now = Instant::now();
        [st.paused_until, st.banned_until]
            .into_iter()
            .flatten()
            .filter(|u| *u > now)
            .map(|u| u - now)
            .max()
    }

    /// Weight charged in the first window's current period (diagnostics).
    pub fn used(&self) -> u32 {
        let st = self.state.lock().unwrap();
        let now = Instant::now();
        st.windows
            .first()
            .map(|(w, ev)| {
                ev.iter()
                    .filter(|(t, _)| now.duration_since(*t) < w.period)
                    .map(|(_, wt)| *wt)
                    .sum()
            })
            .unwrap_or(0)
    }

    pub fn capacity(&self) -> u32 {
        self.state
            .lock()
            .unwrap()
            .windows
            .first()
            .map(|(w, _)| w.capacity)
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn spaces_requests_to_the_window() {
        let gate = Gate::new("t", &[Window::new(10, 1_000)], 8);
        let cancel = CancellationToken::new();
        let start = Instant::now();
        for _ in 0..10 {
            gate.acquire(1, &cancel).await.unwrap();
        }
        assert!(
            start.elapsed() < Duration::from_millis(10),
            "the first 10 fit the window"
        );
        gate.acquire(1, &cancel).await.unwrap();
        assert!(
            start.elapsed() >= Duration::from_millis(1_000),
            "the 11th waits for the window to roll"
        );
        assert_eq!(gate.stats.requests.load(Ordering::Relaxed), 11);
    }

    #[tokio::test(start_paused = true)]
    async fn weighted_requests_consume_more() {
        let gate = Gate::new("t", &[Window::new(10, 60_000)], 8);
        let cancel = CancellationToken::new();
        gate.acquire(5, &cancel).await.unwrap();
        gate.acquire(5, &cancel).await.unwrap();
        let start = Instant::now();
        gate.acquire(5, &cancel).await.unwrap();
        assert!(start.elapsed() >= Duration::from_secs(60));
    }

    #[tokio::test(start_paused = true)]
    async fn pause_holds_new_requests() {
        let gate = Gate::new("t", &[Window::new(100, 1_000)], 8);
        let cancel = CancellationToken::new();
        gate.pause_for(Duration::from_secs(30));
        let start = Instant::now();
        gate.acquire(1, &cancel).await.unwrap();
        assert!(start.elapsed() >= Duration::from_secs(30));
    }

    #[tokio::test(start_paused = true)]
    async fn ban_fails_fast_then_lifts() {
        let gate = Gate::new("t", &[Window::new(100, 1_000)], 8);
        let cancel = CancellationToken::new();
        gate.ban_for(Duration::from_secs(120));
        assert!(matches!(
            gate.acquire(1, &cancel).await,
            Err(MarketError::Banned { .. })
        ));
        tokio::time::advance(Duration::from_secs(121)).await;
        assert!(gate.acquire(1, &cancel).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_releases_a_waiter() {
        let gate = Gate::new("t", &[Window::new(1, 60_000)], 8);
        let cancel = CancellationToken::new();
        gate.acquire(1, &cancel).await.unwrap();
        let waiter_cancel = CancellationToken::new();
        let g = gate.clone();
        let c = waiter_cancel.clone();
        let task = tokio::spawn(async move { g.acquire(1, &c).await.map(|_| ()) });
        tokio::time::advance(Duration::from_secs(1)).await;
        waiter_cancel.cancel();
        assert!(matches!(task.await.unwrap(), Err(MarketError::Cancelled)));
        assert_eq!(
            gate.stats.requests.load(Ordering::Relaxed),
            1,
            "a cancelled request is never counted as sent"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn concurrency_is_capped() {
        let gate = Gate::new("t", &[Window::new(1_000, 1_000)], 2);
        let cancel = CancellationToken::new();
        let a = gate.acquire(1, &cancel).await.unwrap();
        let _b = gate.acquire(1, &cancel).await.unwrap();
        let g = gate.clone();
        let c = cancel.clone();
        let third = tokio::spawn(async move { g.acquire(1, &c).await.map(|_| ()) });
        tokio::time::advance(Duration::from_millis(50)).await;
        assert!(!third.is_finished());
        drop(a);
        third.await.unwrap().unwrap();
    }
}
