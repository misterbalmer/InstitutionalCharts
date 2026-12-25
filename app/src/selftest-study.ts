// A study for the self-test alone (debug runs only): every closed candle is an event, so a live
// notification needs one candle of waiting.
import { registerStudy } from './indicators/engine';
import { INK, plot } from './indicators/style';

registerStudy({
    id: 'selftest',
    title: 'Self-test',
    overlay: true,
    inputs: [],
    alerts: [{ id: 'closed', title: 'Candle closed' }],
    compute: ({ bars, id }) => ({
        series: [plot({ id: id('close'), title: 'Close', bars, values: bars.map((b) => b.close), color: INK.neutral })],
        signals: bars.slice(-30).map((b) => ({ id: 'closed', message: `Closed at ${b.close}`, time: b.time, atClose: true })),
    }),
});
