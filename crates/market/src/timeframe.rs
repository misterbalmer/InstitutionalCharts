//! Timeframes and their native names on every venue. Only NATIVE intervals are served:
//! the app never assembles a candle the exchange did not publish.

use crate::model::{Exchange, VenueId};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Timeframe {
    M1,
    M3,
    M5,
    M15,
    M30,
    H1,
    H2,
    H4,
    H6,
    H8,
    H12,
    D1,
    D2,
    D3,
    W1,
    Mo1,
    Mo3,
}

const MIN: i64 = 60_000;

impl Timeframe {
    pub const ALL: [Timeframe; 17] = [
        Timeframe::M1,
        Timeframe::M3,
        Timeframe::M5,
        Timeframe::M15,
        Timeframe::M30,
        Timeframe::H1,
        Timeframe::H2,
        Timeframe::H4,
        Timeframe::H6,
        Timeframe::H8,
        Timeframe::H12,
        Timeframe::D1,
        Timeframe::D2,
        Timeframe::D3,
        Timeframe::W1,
        Timeframe::Mo1,
        Timeframe::Mo3,
    ];

    /// Length in minutes (months count as 30 and 90 days, the chart's own convention).
    pub fn minutes(self) -> i64 {
        use Timeframe::*;
        match self {
            M1 => 1,
            M3 => 3,
            M5 => 5,
            M15 => 15,
            M30 => 30,
            H1 => 60,
            H2 => 120,
            H4 => 240,
            H6 => 360,
            H8 => 480,
            H12 => 720,
            D1 => 1_440,
            D2 => 2_880,
            D3 => 4_320,
            W1 => 10_080,
            Mo1 => 43_200,
            Mo3 => 129_600,
        }
    }

    /// Nominal duration in ms (calendar months vary; use it for spacing estimates only).
    pub fn nominal_ms(self) -> i64 {
        self.minutes() * MIN
    }

    /// True when every candle opens on a multiple of the duration since the epoch (UTC),
    /// so open times can be checked exactly. Weeks open on Mondays, months on the 1st,
    /// and multi-day candles follow each exchange's own anchor.
    pub fn epoch_aligned(self) -> bool {
        self.minutes() <= 1_440
    }

    /// The source form the chart's `SymbolInfo.timeframes.list` takes (`'1D'`, `'W'`, `'1M'`…).
    pub fn source_label(self) -> &'static str {
        use Timeframe::*;
        match self {
            M1 => "1",
            M3 => "3",
            M5 => "5",
            M15 => "15",
            M30 => "30",
            H1 => "60",
            H2 => "120",
            H4 => "240",
            H6 => "360",
            H8 => "480",
            H12 => "720",
            D1 => "1D",
            D2 => "2D",
            D3 => "3D",
            W1 => "1W",
            Mo1 => "1M",
            Mo3 => "3M",
        }
    }

    /// Parse every spelling the chart may send: bare minutes (`'240'`, `'4320'`), named
    /// periods with an optional count (`'D'`, `'1D'`, `'3D'`, `'W'`, `'M'`, `'3M'`) and the
    /// lower-case aliases (`'15m'`, `'4h'`, `'1d'`, `'1w'`). `M` is a month, `m` a minute.
    pub fn parse(raw: &str) -> Option<Timeframe> {
        let s = raw.trim();
        if s.is_empty() {
            return None;
        }
        let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
        let unit = &s[digits.len()..];
        let count: i64 = if digits.is_empty() {
            1
        } else {
            digits.parse().ok()?
        };
        // Untrusted input (an AI tool argument, a stored layout): a count too large for any
        // timeframe is simply not one, never an overflow.
        let minutes = match unit {
            "" | "m" | "min" => Some(count),
            "h" | "H" => count.checked_mul(60),
            "d" | "D" => count.checked_mul(1_440),
            "w" | "W" => count.checked_mul(10_080),
            "M" | "mo" => count.checked_mul(43_200),
            _ => return None,
        }?;
        Timeframe::ALL
            .into_iter()
            .find(|tf| tf.minutes() == minutes)
    }

    /// The venue's native interval name (REST), or `None` when the venue does not publish
    /// candles of this length.
    pub fn rest_interval(self, venue: VenueId) -> Option<&'static str> {
        use Timeframe::*;
        match venue.exchange() {
            // developers.binance.com — spot `/api/v3/klines` and futures klines share one list.
            Exchange::Binance => Some(match self {
                M1 => "1m",
                M3 => "3m",
                M5 => "5m",
                M15 => "15m",
                M30 => "30m",
                H1 => "1h",
                H2 => "2h",
                H4 => "4h",
                H6 => "6h",
                H8 => "8h",
                H12 => "12h",
                D1 => "1d",
                D3 => "3d",
                W1 => "1w",
                Mo1 => "1M",
                D2 | Mo3 => return None,
            }),
            // bybit-exchange.github.io/docs/v5/enum#interval
            Exchange::Bybit => Some(match self {
                M1 => "1",
                M3 => "3",
                M5 => "5",
                M15 => "15",
                M30 => "30",
                H1 => "60",
                H2 => "120",
                H4 => "240",
                H6 => "360",
                H12 => "720",
                D1 => "D",
                W1 => "W",
                Mo1 => "M",
                H8 | D2 | D3 | Mo3 => return None,
            }),
            // okx.com/docs-v5 — the `utc` variants open at UTC midnight like every other
            // venue; the plain 6H…3M bars open on Hong Kong time and are never used.
            Exchange::Okx => Some(match self {
                M1 => "1m",
                M3 => "3m",
                M5 => "5m",
                M15 => "15m",
                M30 => "30m",
                H1 => "1H",
                H2 => "2H",
                H4 => "4H",
                H6 => "6Hutc",
                H12 => "12Hutc",
                D1 => "1Dutc",
                D2 => "2Dutc",
                D3 => "3Dutc",
                W1 => "1Wutc",
                Mo1 => "1Mutc",
                Mo3 => "3Mutc",
                H8 => return None,
            }),
            // hyperliquid.gitbook.io … info-endpoint#candle-snapshot
            Exchange::Hyperliquid => Some(match self {
                M1 => "1m",
                M3 => "3m",
                M5 => "5m",
                M15 => "15m",
                M30 => "30m",
                H1 => "1h",
                H2 => "2h",
                H4 => "4h",
                H8 => "8h",
                H12 => "12h",
                D1 => "1d",
                D3 => "3d",
                W1 => "1w",
                Mo1 => "1M",
                H6 | D2 | Mo3 => return None,
            }),
        }
    }

    /// Native timeframes of a venue, ascending.
    pub fn supported(venue: VenueId) -> Vec<Timeframe> {
        Timeframe::ALL
            .into_iter()
            .filter(|tf| tf.rest_interval(venue).is_some())
            .collect()
    }

    /// Reverse lookup of a venue's interval name (stream payloads name it).
    pub fn from_interval(venue: VenueId, interval: &str) -> Option<Timeframe> {
        Timeframe::ALL
            .into_iter()
            .find(|tf| tf.rest_interval(venue) == Some(interval))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chart_spellings() {
        assert_eq!(Timeframe::parse("1"), Some(Timeframe::M1));
        assert_eq!(Timeframe::parse("240"), Some(Timeframe::H4));
        assert_eq!(Timeframe::parse("D"), Some(Timeframe::D1));
        assert_eq!(Timeframe::parse("1D"), Some(Timeframe::D1));
        assert_eq!(Timeframe::parse("4320"), Some(Timeframe::D3));
        assert_eq!(Timeframe::parse("3D"), Some(Timeframe::D3));
        assert_eq!(Timeframe::parse("W"), Some(Timeframe::W1));
        assert_eq!(Timeframe::parse("M"), Some(Timeframe::Mo1));
        assert_eq!(Timeframe::parse("1M"), Some(Timeframe::Mo1));
        assert_eq!(Timeframe::parse("3M"), Some(Timeframe::Mo3));
        assert_eq!(Timeframe::parse("129600"), Some(Timeframe::Mo3));
        assert_eq!(Timeframe::parse("15m"), Some(Timeframe::M15));
        assert_eq!(Timeframe::parse("4h"), Some(Timeframe::H4));
        assert_eq!(Timeframe::parse("45"), None);
        assert_eq!(Timeframe::parse("1T"), None);
    }

    #[test]
    fn huge_counts_are_not_timeframes() {
        assert_eq!(Timeframe::parse("99999999999999999M"), None);
        assert_eq!(Timeframe::parse("9223372036854775807h"), None);
        assert_eq!(Timeframe::parse("99999999999999999999999"), None);
    }

    #[test]
    fn venue_tables_round_trip() {
        for venue in VenueId::ALL {
            for tf in Timeframe::supported(venue) {
                let name = tf.rest_interval(venue).unwrap();
                assert_eq!(
                    Timeframe::from_interval(venue, name),
                    Some(tf),
                    "{venue} {name}"
                );
            }
        }
        assert!(Timeframe::H8.rest_interval(VenueId::OkxSwap).is_none());
        assert!(Timeframe::H6
            .rest_interval(VenueId::HyperliquidPerp)
            .is_none());
        assert_eq!(Timeframe::D1.rest_interval(VenueId::OkxSpot), Some("1Dutc"));
    }
}
