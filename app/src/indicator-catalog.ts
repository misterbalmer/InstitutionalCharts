// What each built-in indicator is for: its family, the names traders search for, and
// what it measures. Covers every native indicator Vela ships. An indicator the chart
// offers that is missing here still appears, under "More".

export type FamilyId = 'trend' | 'momentum' | 'volatility' | 'volume' | 'levels' | 'statistics' | 'more';

export const FAMILIES: ReadonlyArray<{ id: FamilyId; name: string; blurb: string }> = [
    { id: 'trend', name: 'Trend', blurb: 'Direction and strength of the prevailing move: moving averages, trend filters, trailing stops.' },
    { id: 'momentum', name: 'Momentum', blurb: 'Speed of price change, overbought/oversold readings, divergences.' },
    { id: 'volatility', name: 'Volatility', blurb: 'How far and how fast price swings: bands, ranges, squeezes.' },
    { id: 'volume', name: 'Volume & Flow', blurb: 'Participation behind moves: volume, money flow, accumulation, volume profile.' },
    { id: 'levels', name: 'Levels & Structure', blurb: 'Support, resistance, swing points and reference prices.' },
    { id: 'statistics', name: 'Statistics', blurb: 'Regression, dispersion, correlation and comparison with other markets.' },
    { id: 'more', name: 'More', blurb: 'Other built-in studies.' },
];

export interface IndicatorMeta {
    family: FamilyId;
    /** Further families it is useful for (search and browse both find it there). */
    also?: FamilyId[];
    abbr?: string;
    /** Words a trader might type: concepts, alternative names. */
    tags: string[];
    /** One or two sentences: what it measures and how it is read. */
    about: string;
    /** Where it draws. */
    pane: 'price' | 'own';
}

const M = (family: FamilyId, pane: IndicatorMeta['pane'], about: string, tags: string[], abbr?: string, also?: FamilyId[]): IndicatorMeta => ({
    family,
    pane,
    about,
    tags,
    ...(abbr ? { abbr } : {}),
    ...(also ? { also } : {}),
});

export const INDICATORS: Record<string, IndicatorMeta> = {
    // ── trend ──
    'moving-average': M('trend', 'price', 'Average closing price over a period (simple, exponential, weighted and other types). Price above a rising average signals an uptrend; crossovers of two averages mark trend changes.', ['sma', 'ema', 'wma', 'hma', 'average', 'crossover', 'golden cross', 'death cross', 'smoothing'], 'MA'),
    rma: M('trend', 'price', 'Wilder’s smoothed average: a slow exponential average used inside RSI and ATR. Follows the trend with little noise.', ['wilder', 'smma', 'smoothing', 'average'], 'RMA'),
    zlema: M('trend', 'price', 'Exponential average with its lag removed by extrapolating recent change, so it turns sooner than an EMA.', ['zero lag', 'ema', 'fast average', 'average'], 'ZLEMA'),
    vidya: M('trend', 'price', 'Average whose speed adapts to momentum: it follows quickly in strong moves and flattens in ranges.', ['adaptive', 'chande', 'average', 'variable'], 'VIDYA'),
    'ma-envelope': M('trend', 'price', 'A moving average with bands a fixed percentage above and below it. Tags of the bands mark stretched price.', ['envelope', 'bands', 'percent', 'mean reversion'], undefined, ['volatility']),
    lsma: M('trend', 'price', 'End point of a least-squares regression line fitted over the period: a responsive trend line.', ['linear regression', 'least squares', 'regression', 'average'], 'LSMA', ['statistics']),
    'linear-regression-slope': M('statistics', 'own', 'Slope of the regression line over the period: positive and rising means a strengthening uptrend.', ['slope', 'regression', 'trend strength'], undefined, ['trend']),
    'guppy-multiple-moving-average': M('trend', 'price', 'Two ribbons of six exponential averages each (short-term traders, long-term investors). Their separation and crossings show trend strength and turns.', ['gmma', 'ribbon', 'ema', 'trend strength'], 'GMMA'),
    supertrend: M('trend', 'price', 'ATR-based trailing line that flips sides when price closes through it: a trend direction and stop level.', ['atr', 'trailing stop', 'stop loss', 'trend filter', 'flip'], undefined, ['volatility']),
    'williams-alligator': M('trend', 'price', 'Three shifted smoothed averages (jaw, teeth, lips). Intertwined lines mean no trend; fanned-out lines a trend.', ['alligator', 'bill williams', 'averages'], undefined),
    'parabolic-sar': M('trend', 'price', 'Dots that trail price and accelerate with the trend; a dot flipping sides marks a possible reversal and a stop.', ['sar', 'stop and reverse', 'trailing stop', 'stop loss', 'reversal'], 'PSAR'),
    'ichimoku-cloud': M('trend', 'price', 'Conversion and base lines, a forward-shifted cloud and a lagging line: trend direction, momentum and support/resistance at a glance.', ['ichimoku', 'kumo', 'cloud', 'tenkan', 'kijun', 'support', 'resistance'], undefined, ['levels']),
    aroon: M('trend', 'own', 'How many bars since the highest high and lowest low of the period. Aroon Up above Down means highs are recent: an uptrend.', ['aroon up', 'aroon down', 'trend start', 'trend strength'], undefined),
    'average-directional-index': M('trend', 'own', 'Strength of the trend regardless of direction (ADX), with +DI/−DI for direction. ADX above about 25 means a trending market.', ['adx', 'dmi', 'directional movement', '+di', '-di', 'trend strength'], 'ADX'),
    'vortex-indicator': M('trend', 'own', 'Two lines measuring upward and downward price travel; their crossovers mark the start of trends.', ['vi', 'vortex', 'trend start', 'crossover'], 'VI'),
    'trend-strength-index': M('trend', 'own', 'Correlation of price with time over the period, from −1 to +1: how cleanly price trends.', ['trend strength', 'correlation', 'tsi'], undefined, ['statistics']),
    'chop-zone': M('trend', 'own', 'Colour-coded slope of an average: shows at a glance whether the market trends or chops.', ['chop', 'trend filter', 'range'], undefined),
    'chande-kroll-stop': M('trend', 'price', 'Stop levels from the highest high and lowest low minus/plus a multiple of ATR, for trailing long and short positions.', ['stop loss', 'trailing stop', 'atr', 'exit'], undefined, ['volatility']),
    'chandelier-exit': M('trend', 'price', 'Trailing stops hung an ATR multiple below the highest high (longs) or above the lowest low (shorts).', ['stop loss', 'trailing stop', 'exit', 'atr'], undefined, ['volatility']),
    'majority-rule': M('trend', 'own', 'Share of bars in the period that closed up: above 50 % means most recent bars rose.', ['breadth', 'up bars', 'percent'], undefined, ['statistics']),

    // ── momentum ──
    rsi: M('momentum', 'own', 'Relative Strength Index: average gains versus losses on a 0–100 scale. Above 70 is overbought, below 30 oversold; divergences warn of turns.', ['overbought', 'oversold', 'divergence', 'wilder', 'relative strength'], 'RSI'),
    stochastic: M('momentum', 'own', 'Where the close sits in the recent high–low range (%K) with a signal line (%D). Above 80 overbought, below 20 oversold.', ['stoch', '%k', '%d', 'overbought', 'oversold', 'crossover'], 'STOCH'),
    'stochastic-rsi': M('momentum', 'own', 'The stochastic formula applied to RSI: a faster, more sensitive overbought/oversold oscillator.', ['stoch rsi', 'overbought', 'oversold', 'rsi'], 'StochRSI'),
    macd: M('momentum', 'own', 'Difference of two exponential averages with a signal line and histogram. Crossovers and the zero line show momentum shifts; divergences warn of turns.', ['moving average convergence divergence', 'histogram', 'signal line', 'crossover', 'divergence', 'ema'], 'MACD', ['trend']),
    ppo: M('momentum', 'own', 'MACD expressed in percent of price, so readings compare across instruments and price levels.', ['percentage price oscillator', 'macd', 'percent'], 'PPO'),
    'awesome-oscillator': M('momentum', 'own', 'Difference of 5- and 34-bar averages of the bar midpoint, as a histogram: market momentum and its turns.', ['ao', 'bill williams', 'histogram', 'saucer'], 'AO'),
    'accelerator-oscillator': M('momentum', 'own', 'The Awesome Oscillator minus its own average: whether momentum is accelerating or decelerating.', ['ac', 'acceleration', 'bill williams'], 'AC'),
    'commodity-channel-index': M('momentum', 'own', 'Distance of typical price from its average, scaled by mean deviation. Beyond ±100 marks unusually strong or stretched moves.', ['cci', 'overbought', 'oversold', 'mean reversion'], 'CCI'),
    'williams-percent-r': M('momentum', 'own', 'Position of the close relative to the period’s high, from 0 to −100. Near 0 overbought, near −100 oversold.', ['%r', 'williams r', 'overbought', 'oversold'], '%R'),
    'chande-momentum-oscillator': M('momentum', 'own', 'Sum of up moves minus down moves over their total, from −100 to +100: pure momentum, unsmoothed.', ['cmo', 'overbought', 'oversold'], 'CMO'),
    'connors-rsi': M('momentum', 'own', 'Average of a short RSI, the RSI of up/down streak length and the percentile of today’s change: a short-term mean-reversion gauge.', ['crsi', 'mean reversion', 'short term', 'rsi', 'streak'], 'CRSI'),
    'fisher-transform': M('momentum', 'own', 'Transforms price position into a near-normal distribution so turning points appear as sharp, clear peaks.', ['fisher', 'turning points', 'reversal', 'gaussian'], undefined),
    trix: M('momentum', 'own', 'Rate of change of a triple-smoothed exponential average: filters out noise, showing only significant momentum.', ['triple ema', 'rate of change', 'smoothing'], 'TRIX'),
    'true-strength-index': M('momentum', 'own', 'Double-smoothed price momentum on a ±100 scale with a signal line: direction and overbought/oversold.', ['tsi', 'double smoothed', 'signal line'], 'TSI'),
    'smi-ergodic': M('momentum', 'own', 'Ergodic form of the True Strength Index with a signal line: momentum direction and crossovers.', ['smi', 'ergodic', 'tsi', 'signal line'], 'SMIO'),
    'schaff-trend-cycle': M('momentum', 'own', 'MACD run through a stochastic cycle: a fast 0–100 oscillator for trend turns.', ['stc', 'cycle', 'macd', 'stochastic'], 'STC', ['trend']),
    'know-sure-thing': M('momentum', 'own', 'Weighted sum of four smoothed rates of change over increasing horizons, with a signal line: long-cycle momentum.', ['kst', 'pring', 'rate of change'], 'KST'),
    'coppock-curve': M('momentum', 'own', 'Weighted average of two long rates of change; turns up from below zero historically marked major lows.', ['coppock', 'long term', 'bottom', 'rate of change'], undefined),
    'detrended-price-oscillator': M('momentum', 'own', 'Price minus a shifted moving average, removing the trend to expose short cycles and their peaks and troughs.', ['dpo', 'cycle', 'detrend'], 'DPO'),
    'rate-of-change': M('momentum', 'own', 'Percent change of price versus N bars ago: speed and direction of the move.', ['roc', 'percent change', 'velocity'], 'ROC'),
    momentum: M('momentum', 'own', 'Price minus price N bars ago: the raw speed of the move.', ['mom', 'velocity', 'change'], 'MOM'),
    'ultimate-oscillator': M('momentum', 'own', 'Buying pressure averaged over three horizons on a 0–100 scale, reducing false signals of single-period oscillators.', ['uo', 'larry williams', 'overbought', 'oversold', 'divergence'], 'UO'),
    'relative-vigor-index': M('momentum', 'own', 'Close minus open relative to the bar range, smoothed, with a signal line: whether bars close strong or weak.', ['rvgi', 'vigor', 'signal line'], 'RVGI'),
    'balance-of-power': M('momentum', 'own', 'Close minus open divided by the range: whether buyers or sellers controlled each bar.', ['bop', 'buyers', 'sellers', 'pressure'], 'BOP', ['volume']),
    'elder-ray': M('momentum', 'own', 'Bull power (high minus EMA) and bear power (low minus EMA): strength of buyers and sellers relative to the trend.', ['bull power', 'bear power', 'elder', 'ema'], undefined),
    'accumulative-swing-index': M('momentum', 'own', 'Running total of Wilder’s swing index: a line that confirms breakouts and trend direction.', ['asi', 'swing index', 'wilder', 'breakout'], 'ASI', ['trend']),
    'advance-decline': M('momentum', 'own', 'Ratio of bars that closed above their open to bars that closed below it over the period: the balance of up and down bars.', ['up bars', 'down bars', 'breadth', 'ratio'], undefined),
    'rank-correlation-index': M('statistics', 'own', 'Spearman rank correlation of price with time, from −100 to +100: how consistently price has been rising or falling.', ['rci', 'spearman', 'rank', 'overbought', 'oversold'], 'RCI', ['momentum']),

    // ── volatility ──
    'bollinger-bands': M('volatility', 'price', 'Moving average with bands two standard deviations away. Narrow bands (a squeeze) precede expansions; tags of the bands mark stretched price.', ['bb', 'bands', 'squeeze', 'standard deviation', 'mean reversion', 'breakout'], 'BB'),
    'percent-b': M('volatility', 'own', 'Where price sits within the Bollinger Bands: 1 at the upper band, 0 at the lower.', ['%b', 'bollinger', 'bands position'], '%B'),
    bandwidth: M('volatility', 'own', 'Width of the Bollinger Bands relative to their middle: low readings mark squeezes before breakouts.', ['bbw', 'bollinger width', 'squeeze', 'breakout'], 'BBW'),
    'keltner-channels': M('volatility', 'price', 'Exponential average with bands a multiple of ATR away: trend channel and breakout levels.', ['kc', 'keltner', 'channel', 'atr', 'breakout'], 'KC', ['trend']),
    'donchian-channels': M('volatility', 'price', 'Highest high and lowest low of the period: breakout levels (the turtle trading system).', ['dc', 'donchian', 'channel', 'breakout', 'turtle', 'highest high', 'lowest low'], 'DC', ['levels']),
    'moving-average-channel': M('volatility', 'price', 'Moving averages of the highs and of the lows, forming a channel around price.', ['channel', 'average', 'highs', 'lows'], undefined, ['trend']),
    'standard-error-bands': M('volatility', 'price', 'Regression line with bands of its standard error: tight bands mean a clean trend.', ['regression', 'bands', 'standard error'], undefined, ['statistics']),
    'volatility-index': M('volatility', 'own', 'Average true range expressed as a volatility gauge over the period.', ['volatility', 'range', 'atr'], undefined),
    'average-true-range': M('volatility', 'own', 'Average of the true range (including gaps): how much the instrument typically moves per bar. Used to size stops and positions.', ['atr', 'true range', 'stop loss', 'position size', 'wilder'], 'ATR'),
    'historical-volatility': M('volatility', 'own', 'Annualised standard deviation of log returns, in percent: realised volatility.', ['hv', 'realised volatility', 'realized volatility', 'standard deviation', 'annualised'], 'HV', ['statistics']),
    'volatility-ohlc': M('volatility', 'own', 'Volatility estimated from open, high, low and close (a range-based estimator), more efficient than close-to-close.', ['garman klass', 'parkinson', 'range estimator', 'realised volatility'], undefined, ['statistics']),
    'volatility-close-to-close': M('volatility', 'own', 'Annualised volatility from close-to-close returns.', ['close to close', 'realised volatility', 'standard deviation'], undefined, ['statistics']),
    'volatility-zero-trend': M('volatility', 'own', 'Close-to-close volatility assuming zero mean return (no trend term).', ['zero trend', 'close to close', 'realised volatility'], undefined, ['statistics']),
    'chaikin-volatility': M('volatility', 'own', 'Rate of change of the average high–low range: whether ranges are widening or narrowing.', ['chaikin', 'range', 'expansion'], undefined),
    'mass-index': M('volatility', 'own', 'Sum of the ratio of two range averages: a “reversal bulge” above 27 then below 26.5 warns of a turn.', ['mass', 'reversal bulge', 'range', 'dorsey'], undefined),
    'ulcer-index': M('volatility', 'own', 'Depth and duration of drawdowns from recent highs: downside risk only.', ['ui', 'drawdown', 'risk', 'downside'], 'UI', ['statistics']),
    'choppiness-index': M('volatility', 'own', 'Whether the market trends (low values) or moves sideways (high values), from 0 to 100.', ['chop', 'ci', 'range', 'sideways', 'trend filter'], 'CHOP', ['trend']),
    'ttm-squeeze': M('volatility', 'own', 'Bollinger Bands inside Keltner Channels mark a squeeze; the histogram shows the momentum of the breakout that follows.', ['squeeze', 'carter', 'breakout', 'bollinger', 'keltner', 'momentum'], 'TTM', ['momentum']),
    'relative-volatility-index': M('volatility', 'own', 'RSI computed on standard deviation instead of price change: whether volatility rises with up or down moves.', ['rvi', 'dorsey', 'standard deviation', 'rsi'], 'RVI', ['momentum']),
    'gator-oscillator': M('volatility', 'own', 'Distances between the Alligator lines as a histogram: when the trend wakes up and when it sleeps.', ['gator', 'alligator', 'bill williams'], undefined, ['trend']),

    // ── volume & flow ──
    volume: M('volume', 'own', 'Traded volume per bar, coloured by bar direction.', ['vol', 'traded', 'participation'], 'VOL'),
    vpvr: M('volume', 'price', 'Volume traded at each price over the visible range, with the point of control and value area: where the market did business.', ['volume profile', 'poc', 'point of control', 'value area', 'support', 'resistance', 'order flow'], 'VPVR', ['levels']),
    vwap: M('volume', 'price', 'Average price weighted by volume, reset each session: the fair price institutions benchmark against.', ['volume weighted average price', 'vwap', 'fair value', 'session', 'intraday'], 'VWAP', ['levels']),
    'on-balance-volume': M('volume', 'own', 'Running total adding volume on up closes and subtracting it on down closes: whether volume confirms the move.', ['obv', 'accumulation', 'divergence', 'granville'], 'OBV'),
    'net-volume': M('volume', 'own', 'Volume of up bars minus volume of down bars, per bar.', ['delta', 'buy volume', 'sell volume', 'order flow'], undefined),
    'accumulation-distribution': M('volume', 'own', 'Running total of volume weighted by where each bar closes within its range: accumulation versus distribution.', ['a/d', 'ad line', 'accumulation', 'distribution', 'money flow'], 'A/D'),
    'chaikin-money-flow': M('volume', 'own', 'Accumulation/distribution volume over total volume for the period, from −1 to +1: buying or selling pressure.', ['cmf', 'money flow', 'buying pressure', 'selling pressure'], 'CMF'),
    'chaikin-oscillator': M('volume', 'own', 'MACD of the accumulation/distribution line: momentum of money flow.', ['chaikin', 'a/d', 'money flow', 'momentum'], undefined, ['momentum']),
    'ease-of-movement': M('volume', 'own', 'Price change relative to volume: how easily price moves. High values mean big moves on little volume.', ['eom', 'emv', 'arms'], 'EOM'),
    'force-index': M('volume', 'own', 'Price change times volume, smoothed: the force behind each move.', ['fi', 'elder', 'force'], 'FI', ['momentum']),
    'klinger-oscillator': M('volume', 'own', 'Volume force over two exponential averages with a signal line: long-term money flow with short-term turns.', ['kvo', 'klinger', 'money flow', 'signal line'], 'KVO'),
    'money-flow-index': M('volume', 'own', 'RSI weighted by volume, 0–100: overbought above 80, oversold below 20.', ['mfi', 'money flow', 'overbought', 'oversold', 'volume rsi'], 'MFI', ['momentum']),
    'negative-volume-index': M('volume', 'own', 'Cumulative price change on days volume falls: said to track informed (“smart money”) activity.', ['nvi', 'smart money', 'volume'], 'NVI'),
    'positive-volume-index': M('volume', 'own', 'Cumulative price change on days volume rises: the crowd’s activity.', ['pvi', 'crowd', 'volume'], 'PVI'),
    'price-volume-trend': M('volume', 'own', 'Running total of volume weighted by percent price change: confirms trends with volume.', ['pvt', 'volume price trend', 'accumulation'], 'PVT'),
    'volume-oscillator': M('volume', 'own', 'Difference between a fast and a slow volume average, in percent: whether participation is rising.', ['vo', 'volume trend', 'participation'], undefined),
    pvo: M('volume', 'own', 'MACD of volume in percent, with a signal line and histogram: volume momentum.', ['percentage volume oscillator', 'volume macd'], 'PVO'),
    'volume-flow-indicator': M('volume', 'own', 'Volume moved in the direction of significant price changes, ignoring noise: a refined OBV.', ['vfi', 'money flow', 'obv'], 'VFI'),
    'intraday-intensity': M('volume', 'own', 'Volume weighted by where the close falls within the bar range: buying versus selling intensity.', ['iii', 'intensity', 'bostian', 'money flow'], 'III'),

    // ── levels & structure ──
    'pivot-points': M('levels', 'price', 'Pivot, support and resistance levels from the previous period’s high, low and close (standard and other methods).', ['pivots', 'support', 'resistance', 'r1', 's1', 'floor pivots', 'camarilla', 'fibonacci'], 'PP'),
    '52-week-high-low': M('levels', 'price', 'The highest high and lowest low of the last 52 weeks: the yearly range as reference levels.', ['52 week', 'yearly high', 'yearly low', 'range', 'breakout'], undefined),
    zigzag: M('levels', 'price', 'Connects swing highs and lows larger than a threshold, removing smaller moves: market structure at a glance.', ['swings', 'swing high', 'swing low', 'structure', 'waves', 'elliott'], undefined),
    'williams-fractal': M('levels', 'price', 'Marks bars whose high (or low) is the extreme of the bars around it: local swing points.', ['fractals', 'swing high', 'swing low', 'bill williams', 'structure'], undefined),
    'median-price': M('levels', 'price', 'The midpoint of each bar, (high + low) / 2.', ['hl2', 'midpoint', 'median'], 'HL2', ['statistics']),
    'typical-price': M('levels', 'price', 'The average of high, low and close of each bar.', ['hlc3', 'typical'], 'HLC3', ['statistics']),
    'average-price': M('levels', 'price', 'The average of open, high, low and close of each bar.', ['ohlc4', 'average'], 'OHLC4', ['statistics']),

    // ── statistics ──
    'correlation-coefficient': M('statistics', 'own', 'Pearson correlation between this instrument and another symbol, from −1 to +1.', ['correlation', 'pearson', 'relationship', 'pairs'], 'CC'),
    'correlation-log': M('statistics', 'own', 'Correlation of log returns with another symbol: co-movement of percentage moves.', ['correlation', 'log returns', 'pairs'], undefined),
    'standard-deviation': M('statistics', 'own', 'Standard deviation of price over the period: dispersion around the mean.', ['stdev', 'sd', 'dispersion', 'volatility'], 'SD', ['volatility']),
    'standard-error': M('statistics', 'own', 'Standard error of the regression line: how far prices scatter around the trend.', ['se', 'regression', 'scatter'], undefined, ['volatility']),
    compare: M('statistics', 'price', 'Overlays another symbol on the chart, in percent, to compare performance (for example the same asset on another exchange).', ['compare', 'overlay', 'relative performance', 'spread', 'other exchange'], undefined),
};

/** The app's own indicators, by study id. */
const STUDIES: Record<string, IndicatorMeta> = {
    'ai-channels': M('trend', 'price', 'Groups the latest closes into price clusters and draws the highest and lowest cluster as a channel, or as a trailing stop.', ['clustering', 'k-means', 'adaptive', 'trailing stop', 'channel', 'machine learning'], undefined, ['volatility']),
    'ai-supertrend-oscillator': M('momentum', 'own', 'The distance of price to many SuperTrends, grouped in three: a bullish, a bearish and a consensus reading. Points mark where all of them agree.', ['supertrend', 'clustering', 'k-means', 'oscillator', 'consensus', 'machine learning'], undefined, ['trend']),
    'supertrend-ai': M('trend', 'price', 'A SuperTrend that chooses its own factor: a range of factors is grouped by recent performance and the chosen group is followed. Signals carry a strength from 0 to 10.', ['supertrend', 'clustering', 'k-means', 'adaptive', 'trailing stop', 'stop loss', 'machine learning'], undefined, ['volatility']),
    'breakout-detector': M('levels', 'price', 'Closes beyond the previous day’s (or another period’s) high or low, followed as a trade with target and stop. A dashboard counts wins, losses and false breakouts.', ['breakout', 'false breakout', 'previous high', 'previous low', 'higher timeframe', 'htf', 'mtf', 'take profit', 'stop loss', 'win rate'], undefined),
    'htf-candles': M('levels', 'price', 'The latest candles of a higher timeframe beside the chart, joined to the candles that made their high and low, with the share of rising and falling candles inside.', ['higher timeframe', 'htf', 'mtf', 'multi timeframe', 'projection', 'candles', 'sentiment'], undefined),
    'previous-highs-lows': M('levels', 'price', 'Highs and lows of the previous hours, days, weeks, months or years as levels, with a zone around the outermost ones.', ['previous day high', 'previous day low', 'previous week', 'pdh', 'pdl', 'pwh', 'pwl', 'support', 'resistance'], undefined),
    'vwap-period-closes': M('volume', 'price', 'Where the volume-weighted average price stood when each day, week, month, quarter or year ended, with the path that led there.', ['vwap', 'anchored vwap', 'previous vwap', 'fair value', 'support', 'resistance'], 'VWAP', ['levels']),
    'master-pattern': M('levels', 'price', 'Contractions between a lower high and a higher low, the breakout from them and the return through them, with untouched swing highs and lows as liquidity levels.', ['contraction', 'expansion', 'consolidation', 'liquidity', 'breakout', 'swing high', 'swing low'], undefined, ['volatility']),
    'trading-sessions': M('levels', 'price', 'Up to four trading sessions with their range, trend line, mean, VWAP and high/low, and a dashboard with trend, volume and deviation.', ['sessions', 'new york', 'london', 'tokyo', 'sydney', 'range', 'vwap', 'dashboard'], undefined, ['volume']),
    killzones: M('levels', 'price', 'The New York, London open, London close and Asian windows as shaded zones, with retracement levels of their range.', ['kill zone', 'ict', 'sessions', 'london', 'new york', 'asian range', 'fibonacci', 'retracement'], undefined),
    'opening-range-targets': M('levels', 'price', 'The range of the first part of the day (or of your own hours), targets at steps beyond it, breakout signals, and an average that restarts each day.', ['orb', 'opening range', 'targets', 'breakout', 'daily bias', 'moving average'], undefined, ['trend']),
    'session-levels': M('levels', 'price', 'How far price usually travels from a session’s open: three levels on each side from past sessions, with how often each was reached.', ['session', 'percentile', 'prediction', 'hit rate', 'open', 'range'], undefined, ['statistics']),
    'opening-range-breakout': M('levels', 'price', 'Opening range with extension targets and their hit rates, first breakouts with high or low volume, a trailing stop and the range’s volume profile.', ['orb', 'opening range', 'breakout', 'hit rate', 'trailing stop', 'stop loss', 'volume profile', 'fibonacci'], 'ORB', ['volume']),
    'zone-intelligence': M('levels', 'price', 'Supply and demand zones: the candle before a run that left a price gap marks a zone, until a candle closes through it.', ['supply', 'demand', 'zones', 'order block', 'imbalance', 'support', 'resistance'], 'ZIS'),
};

export function metaOf(type: string): IndicatorMeta {
    return INDICATORS[type] ?? STUDIES[type] ?? { family: 'more', pane: 'own', about: '', tags: [] };
}
