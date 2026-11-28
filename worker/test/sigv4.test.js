import test from "node:test";
import assert from "node:assert/strict";
import { presign } from "../src/sigv4.js";

test("matches AWS's official presigned-URL example (SigV4 query auth)", async () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const url = await presign({
    method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1", expiresIn: 86400, date: new Date("2013-05-24T00:00:00Z"),
  });
  assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
});

test("R2 style URL: path-style, odd characters encoded once, PUT differs from GET", async () => {
  const base = { host: "acct.r2.cloudflarestorage.com", path: "/bkt/clips/a b+c.mp4", accessKeyId: "AK", secretAccessKey: "SK", expiresIn: 900, date: new Date("2026-01-02T03:04:05Z") };
  const put = await presign({ ...base, method: "PUT" });
  const get = await presign({ ...base, method: "GET" });
  assert.ok(put.startsWith("https://acct.r2.cloudflarestorage.com/bkt/clips/a%20b%2Bc.mp4?"));
  assert.ok(put.includes("X-Amz-Date=20260102T030405Z") && put.includes("X-Amz-Expires=900") && put.includes("X-Amz-SignedHeaders=host"));
  assert.notEqual(put.split("Signature=")[1], get.split("Signature=")[1]);
  assert.ok(!put.includes("SK"));
});
