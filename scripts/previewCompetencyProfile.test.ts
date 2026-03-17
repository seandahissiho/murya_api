import assert from 'node:assert/strict';
import test from 'node:test';
import {selectRankingNeighbors} from '../src/utils/ranking';

type Row = {userJobId: string; rank: number};

const makeRows = (ids: string[]): Row[] =>
    ids.map((id, index) => ({userJobId: id, rank: index + 1}));

test('selectRankingNeighbors returns the current user when the ranking contains one row', () => {
    const rows = makeRows(['u1']);
    const result = selectRankingNeighbors(rows, 'u1');
    assert.equal(result.me?.userJobId, 'u1');
    assert.equal(result.top?.userJobId, 'u1');
    assert.equal(result.betweenTop, null);
    assert.equal(result.betweenBottom, null);
});

test('selectRankingNeighbors exposes the next user when the current user is on top', () => {
    const rows = makeRows(['u1', 'u2', 'u3']);
    const result = selectRankingNeighbors(rows, 'u1');
    assert.equal(result.me?.userJobId, 'u1');
    assert.equal(result.top?.userJobId, 'u1');
    assert.equal(result.betweenTop, null);
    assert.equal(result.betweenBottom?.userJobId, 'u2');
});

test('selectRankingNeighbors keeps the top anchor when the current user is in the middle', () => {
    const rows = makeRows(['u1', 'u2', 'u3', 'u4', 'u5']);
    const result = selectRankingNeighbors(rows, 'u4');
    assert.equal(result.me?.userJobId, 'u4');
    assert.equal(result.top?.userJobId, 'u1');
    assert.equal(result.betweenTop?.userJobId, 'u2');
    assert.equal(result.betweenBottom, null);
});
