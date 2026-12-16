test("market period metrics normalize absent nested provider metric groups", () => {
  const metrics = getPeriodMetrics({ volume: null, txns: null }, "h1");
  assert.equal(metrics.volume, 0);
  assert.equal(metrics.buys, 0);
  assert.equal(metrics.sells, 0);
  assert.equal(metrics.transactions, 0);
  assert.equal(metrics.valid, true);
});