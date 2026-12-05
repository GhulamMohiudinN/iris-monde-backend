"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { connectDb } = require("../src/config/database");

const quiet = () => {
  const log = console.log;
  console.log = () => {};
  return () => { console.log = log; };
};

test("retries a failed connection attempt and then succeeds", async () => {
  const restore = quiet();
  let calls = 0;
  const connect = async () => {
    calls += 1;
    if (calls < 3) throw new Error("server selection timed out");
  };
  try {
    await connectDb("mongodb://example", { connect });
  } finally {
    restore();
  }
  assert.strictEqual(calls, 3);
});

test("gives up after the set number of attempts and reports the error", async () => {
  const restore = quiet();
  let calls = 0;
  const connect = async () => { calls += 1; throw new Error("not whitelisted"); };
  try {
    await assert.rejects(connectDb("mongodb://example", { connect, attempts: 2 }), /not whitelisted/);
  } finally {
    restore();
  }
  assert.strictEqual(calls, 2);
});

test("a later call tries again after a failure", async () => {
  const restore = quiet();
  let calls = 0;
  const failing = async () => { calls += 1; throw new Error("down"); };
  const working = async () => { calls += 1; };
  try {
    await assert.rejects(connectDb("mongodb://example", { connect: failing, attempts: 1 }));
    await connectDb("mongodb://example", { connect: working, attempts: 1 });
  } finally {
    restore();
  }
  assert.strictEqual(calls, 2);
});

test("callers arriving together share one attempt", async () => {
  const restore = quiet();
  let calls = 0;
  const connect = () => { calls += 1; return new Promise((r) => setTimeout(r, 20)); };
  try {
    await Promise.all([1, 2, 3, 4].map(() => connectDb("mongodb://example", { connect })));
  } finally {
    restore();
  }
  assert.strictEqual(calls, 1);
});

test("refuses without a URL", async () => {
  await assert.rejects(connectDb(undefined), /MONGODB_URL is not set/);
});
