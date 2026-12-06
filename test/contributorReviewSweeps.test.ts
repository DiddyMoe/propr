import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const { contributorReviewPollIntervalMs } = await import('../src/daemon/contributorReviewSweeps.js');
const { closeConnection } = await import('@propr/core');

after(async () => {
    await closeConnection();
});

test('the poll interval is whole seconds of at least 15, otherwise the 60-second default', () => {
    const cases: Array<[string | undefined, number]> = [
        [undefined, 60_000], ['', 60_000], ['15', 15_000], [' 45 ', 45_000], ['14', 60_000], ['20.5', 60_000], ['30s', 60_000],
    ];
    for (const [value, expected] of cases) {
        const env = value === undefined ? {} : { CONTRIBUTOR_REVIEW_POLL_INTERVAL_SECONDS: value };
        assert.equal(contributorReviewPollIntervalMs(env), expected, JSON.stringify(value));
    }
});
