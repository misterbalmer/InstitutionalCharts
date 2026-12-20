//! Exchange price precision: which prices an instrument can trade at.
//!
//! Sources (read 2026-12-08):
//! * Binance: `exchangeInfo` `PRICE_FILTER.tickSize` (spot, USDⓈ-M, COIN-M).
//! * Bybit V5: `instruments-info` `priceFilter.tickSize`.
//! * OKX V5: `instruments` `tickSz`.
//! * Hyperliquid, "Tick and lot size": "Prices can have up to 5 significant figures, but no
//!   more than `MAX_DECIMALS - szDecimals` decimal places where `MAX_DECIMALS` is 6 for perps
//!   and 8 for spot", and "Integer prices are always allowed, regardless of the number of
//!   significant figures."
//!
//! Every price InstitutionalCharts produces itself (a level picked on the chart, an alert typed in) is
//! brought onto this grid, so a stored alert level is a price the exchange can print.

use serde::{Deserialize, Serialize};

/// How an exchange constrains an instrument's prices.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PriceRule {
    /// Every price is a whole multiple of `tick`.
    #[serde(rename_all = "camelCase")]
    Tick { tick: f64 },
    /// At most `figures` significant figures and at most `max_decimals` decimal places;
    /// integers are always valid (Hyperliquid).
    #[serde(rename_all = "camelCase")]
    SignificantFigures { figures: u32, max_decimals: u32 },
}

/// Fraction digits of a tick size (`0.01` → 2, `0.5` → 1, `5e-7` → 7, `10` → 0).
pub fn tick_decimals(tick: f64) -> u32 {
    for d in 0..=15u32 {
        let scaled = tick * 10f64.powi(d as i32);
        if (scaled - scaled.round()).abs() <= scaled.abs() * 1e-9 {
            return d;
        }
    }
    15
}

/// Digits before the decimal point (`0.0123` → -1, `9.5` → 1, `47673` → 5).
fn int_digits(p: f64) -> i32 {
    let mut k = p.log10().floor() as i32;
    // `log10` may land a hair off at exact powers of ten.
    while 10f64.powi(k) > p {
        k -= 1;
    }
    while 10f64.powi(k + 1) <= p {
        k += 1;
    }
    k + 1
}

/// `p` written with `decimals` fraction digits, read back: the f64 nearest that decimal.
fn at_decimals(p: f64, decimals: u32) -> f64 {
    format!("{:.*}", decimals as usize, p).parse().unwrap_or(p)
}

impl PriceRule {
    /// Fraction digits a valid price near `price` carries.
    pub fn decimals_at(&self, price: f64) -> u32 {
        match *self {
            PriceRule::Tick { tick } => tick_decimals(tick),
            PriceRule::SignificantFigures {
                figures,
                max_decimals,
            } => {
                if !price.is_finite() || price <= 0.0 {
                    return max_decimals;
                }
                (figures as i32 - int_digits(price)).clamp(0, max_decimals as i32) as u32
            }
        }
    }

    /// The distance from `price` to the next valid price above it.
    pub fn step_at(&self, price: f64) -> f64 {
        match *self {
            PriceRule::Tick { tick } => tick,
            PriceRule::SignificantFigures { .. } => 10f64.powi(-(self.decimals_at(price) as i32)),
        }
    }

    /// The valid price nearest `price`.
    pub fn round(&self, price: f64) -> f64 {
        if !price.is_finite() {
            return price;
        }
        match *self {
            PriceRule::Tick { tick } => {
                at_decimals((price / tick).round() * tick, tick_decimals(tick))
            }
            PriceRule::SignificantFigures { .. } => at_decimals(price, self.decimals_at(price)),
        }
    }

    /// The largest valid price at or below `price` (`price` itself when already valid).
    /// Use to widen a range downward without ever shrinking it.
    pub fn floor(&self, price: f64) -> f64 {
        self.snap(price, false)
    }

    /// The smallest valid price at or above `price` (`price`'s grid value when already
    /// valid). Use to widen a range upward without ever shrinking it.
    pub fn ceil(&self, price: f64) -> f64 {
        self.snap(price, true)
    }

    fn snap(&self, price: f64, up: bool) -> f64 {
        if !price.is_finite() {
            return price;
        }
        let step = self.step_at(price);
        let decimals = match *self {
            PriceRule::Tick { tick } => tick_decimals(tick),
            PriceRule::SignificantFigures { .. } => self.decimals_at(price),
        };
        let q = price / step;
        let r = q.round();
        // A price already on the grid divides to a hair off an integer; keep it. The
        // tolerance is absolute in steps: a relative one would swallow real offsets once
        // `q` is large (tick 1e-8 at a price of 2.5 is q = 2.5e8).
        let n = if (q - r).abs() <= 1e-6 {
            r
        } else if up {
            q.ceil()
        } else {
            q.floor()
        };
        // Within one decade the significant-figure step is constant, and the decade's
        // edges (powers of ten) are valid, so one step of the grid at `price` is exact.
        at_decimals(n * step, decimals)
    }

    /// Whether `price` is on the exchange's grid (to within float representation).
    pub fn is_valid(&self, price: f64) -> bool {
        if !price.is_finite() || price <= 0.0 {
            return false;
        }
        let r = self.round(price);
        (r - price).abs() <= self.step_at(price) * 1e-6
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HL_PERP_SZ0: PriceRule = PriceRule::SignificantFigures {
        figures: 5,
        max_decimals: 6,
    };
    const HL_PERP_SZ1: PriceRule = PriceRule::SignificantFigures {
        figures: 5,
        max_decimals: 5,
    };
    const HL_SPOT_SZ3: PriceRule = PriceRule::SignificantFigures {
        figures: 5,
        max_decimals: 5,
    };

    #[test]
    fn tick_decimals_of_common_ticks() {
        assert_eq!(tick_decimals(0.01), 2);
        assert_eq!(tick_decimals(0.1), 1);
        assert_eq!(tick_decimals(0.5), 1);
        assert_eq!(tick_decimals(0.25), 2);
        assert_eq!(tick_decimals(1.0), 0);
        assert_eq!(tick_decimals(10.0), 0);
        assert_eq!(tick_decimals(0.00000001), 8);
        assert_eq!(tick_decimals(5e-7), 7);
    }

    #[test]
    fn tick_rounding_is_exact_decimal() {
        let r = PriceRule::Tick { tick: 0.01 };
        assert_eq!(r.round(47634.83272940075), 47634.83);
        assert!(r.is_valid(47634.83));
        assert!(!r.is_valid(47634.835));
        let half = PriceRule::Tick { tick: 0.5 };
        assert_eq!(half.round(100.26), 100.5);
        assert_eq!(half.round(100.24), 100.0);
        assert!(half.is_valid(100.5));
        assert!(!half.is_valid(100.2));
        let tiny = PriceRule::Tick { tick: 1e-8 };
        assert_eq!(tiny.round(0.000012345678912), 0.00001235);
        assert!(tiny.is_valid(0.00001235));
        // Large multiples of 0.1 are valid despite binary representation.
        assert!(PriceRule::Tick { tick: 0.1 }.is_valid(123456.7));
    }

    #[test]
    fn hyperliquid_examples_from_the_documentation() {
        // "1234.5 is valid but 1234.56 is not (too many significant figures)"
        assert!(HL_PERP_SZ0.is_valid(1234.5));
        assert!(!HL_PERP_SZ0.is_valid(1234.56));
        // "0.001234 is valid, but 0.0012345 is not (more than 6 decimal places)"
        assert!(HL_PERP_SZ0.is_valid(0.001234));
        assert!(!HL_PERP_SZ0.is_valid(0.0012345));
        // "If szDecimals = 1, 0.01234 is valid but 0.012345 is not"
        assert!(HL_PERP_SZ1.is_valid(0.01234));
        assert!(!HL_PERP_SZ1.is_valid(0.012345));
        // "123456 is a valid price even though 12345.6 is not"
        assert!(HL_PERP_SZ0.is_valid(123456.0));
        assert!(!HL_PERP_SZ0.is_valid(12345.6));
        // Spot: "0.0001234 is valid if szDecimals is 0 or 1, but not if szDecimals is greater than 2"
        let spot_sz1 = PriceRule::SignificantFigures {
            figures: 5,
            max_decimals: 7,
        };
        assert!(spot_sz1.is_valid(0.0001234));
        assert!(!HL_SPOT_SZ3.is_valid(0.0001234));
    }

    #[test]
    fn hyperliquid_steps_follow_the_price() {
        assert_eq!(HL_PERP_SZ0.step_at(47673.0), 1.0);
        assert_eq!(HL_PERP_SZ0.step_at(9999.9), 0.1);
        assert_eq!(HL_PERP_SZ0.step_at(10000.0), 1.0);
        assert_eq!(HL_PERP_SZ0.step_at(1.2345), 0.0001);
        assert_eq!(HL_PERP_SZ0.round(47673.4), 47673.0);
        assert_eq!(HL_PERP_SZ0.round(99999.6), 100000.0);
        assert_eq!(HL_PERP_SZ0.round(0.0099999), 0.01);
        assert_eq!(HL_PERP_SZ0.decimals_at(1000.0), 1);
        assert_eq!(HL_PERP_SZ0.decimals_at(999.99), 2);
    }

    #[test]
    fn floor_and_ceil_widen_onto_the_grid() {
        let t = PriceRule::Tick { tick: 0.01 };
        assert_eq!(t.floor(100.017), 100.01);
        assert_eq!(t.ceil(100.011), 100.02);
        // Already valid prices stay put despite binary representation.
        assert_eq!(t.floor(100.01), 100.01);
        assert_eq!(t.ceil(100.01), 100.01);
        assert_eq!(t.ceil(0.1 + 0.2), 0.3);
        let h = PriceRule::Tick { tick: 0.5 };
        assert_eq!(h.floor(100.4), 100.0);
        assert_eq!(h.ceil(100.1), 100.5);
        assert_eq!(h.ceil(100.5), 100.5);
        // Significant figures: the step follows the price, decade edges are valid.
        assert_eq!(HL_PERP_SZ0.floor(47673.6), 47673.0);
        assert_eq!(HL_PERP_SZ0.ceil(47673.2), 47674.0);
        assert_eq!(HL_PERP_SZ0.ceil(99999.6), 100000.0);
        assert_eq!(HL_PERP_SZ0.ceil(9999.95), 10000.0);
        assert_eq!(HL_PERP_SZ0.floor(10000.4), 10000.0);
        assert_eq!(HL_PERP_SZ0.floor(1.23456), 1.2345);
        assert_eq!(HL_PERP_SZ0.ceil(1.23451), 1.2346);
        // Large step counts still widen: tick 1e-8 at prices above 1.
        let fine = PriceRule::Tick { tick: 1e-8 };
        assert_eq!(fine.floor(2.500000015), 2.50000001);
        assert_eq!(fine.ceil(2.500000011), 2.50000002);
        assert_eq!(fine.floor(2.50000001), 2.50000001);
        assert_eq!(fine.ceil(123.45678901), 123.45678901);
        assert_eq!(fine.ceil(123.456789011), 123.45678902);
        for p in [47673.6, 99999.6, 9999.95, 1.23456, 0.00123456] {
            assert!(HL_PERP_SZ0.floor(p) <= p && HL_PERP_SZ0.is_valid(HL_PERP_SZ0.floor(p)));
            assert!(HL_PERP_SZ0.ceil(p) >= p && HL_PERP_SZ0.is_valid(HL_PERP_SZ0.ceil(p)));
        }
    }

    #[test]
    fn serde_shape() {
        let j = serde_json::to_string(&PriceRule::Tick { tick: 0.1 }).unwrap();
        assert_eq!(j, r#"{"kind":"tick","tick":0.1}"#);
        let j = serde_json::to_string(&HL_PERP_SZ1).unwrap();
        assert_eq!(
            j,
            r#"{"kind":"significantFigures","figures":5,"maxDecimals":5}"#
        );
    }
}
