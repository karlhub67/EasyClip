import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { isPublicIp, checkUrlSyntax, createFetcher, PolicyError } from "../src/ssrf.js";

test("blocks private, loopback, link-local and reserved IPv4", () => {
  for (const ip of ["0.0.0.0", "10.1.2.3", "127.0.0.1", "127.255.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "100.64.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "192.0.2.1", "203.0.113.9"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
});
test("allows public IPv4", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "93.184.216.34"]) assert.equal(isPublicIp(ip), true, ip);
});
test("blocks private and tricky IPv6", () => {
  for (const ip of ["::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1",
    "::ffff:169.254.169.254", "64:ff9b::a00:1", "2002:7f00:1::1", "2001:db8::1", "2001:0:4136:e378::1", "::127.0.0.1"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
});
test("allows public IPv6", () => {
  for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) assert.equal(isPublicIp(ip), true, ip);
});
test("garbage is blocked", () => {
  for (const ip of ["", "abc", "1.2.3", "999.1.1.1", "fe80::1%eth0", null, undefined, 5]) assert.equal(isPublicIp(ip), false, String(ip));
});

test("URL syntax: https only, no credentials, standard port, no local names", () => {
  assert.ok(checkUrlSyntax("https://example.com/a.mp4"));
  for (const bad of ["http://example.com/a.mp4", "ftp://x.com/a", "file:///etc/passwd", "https://user:pw@example.com/", "https://example.com:8443/",
    "https://localhost/a", "https://foo.localhost/a", "https://metadata.google.internal/", "https://printer.local/", "not a url"]) {
    assert.throws(() => checkUrlSyntax(bad), PolicyError, bad);
  }
});

// Local servers stand in for the internet; names map to addresses through the injected resolver.
function setup() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === "/ok") { res.writeHead(200, { "content-length": 2 }); return res.end("hi"); }
    if (req.url === "/to-private-ip") { res.writeHead(302, { location: `http://169.254.169.254:${server.address().port}/latest` }); return res.end(); }
    if (req.url === "/to-private-name") { res.writeHead(302, { location: `http://evil.test:${server.address().port}/x` }); return res.end(); }
    if (req.url === "/to-ok") { res.writeHead(302, { location: "/ok" }); return res.end(); }
    if (req.url === "/loop") { res.writeHead(302, { location: "/loop" }); return res.end(); }
    res.writeHead(404); res.end();
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => {
    const port = String(server.address().port);
    const map = { "good.test": ["127.0.0.1"], "evil.test": ["10.0.0.5"], "mixed.test": ["8.8.8.8", "127.0.0.1"], "meta.test": ["169.254.169.254"] };
    const fetcher = createFetcher({
      protocols: ["http:"], ports: [port], request: http.request,
      isAllowedIp: (ip) => ip === "127.0.0.1" ? hostIsGood : isPublicIp(ip),   // loopback only for the test server
      resolve: async (h) => { if (!map[h]) throw new Error("nxdomain"); hostIsGood = h === "good.test"; return map[h].map((address) => ({ address, family: 4 })); },
    });
    let hostIsGood = false;
    r({ server, port, fetcher, hits });
  }));
}

test("fetcher: public-ish host works, follows safe redirects", async () => {
  const { server, port, fetcher } = await setup();
  const res = await fetcher.get(`http://good.test:${port}/to-ok`);
  assert.equal(res.statusCode, 200);
  res.resume(); server.close();
});
test("fetcher: blocks hostnames that resolve to private IPs", async () => {
  const { server, port, fetcher, hits } = await setup();
  for (const h of ["evil.test", "meta.test", "mixed.test"]) {
    await assert.rejects(fetcher.get(`http://${h}:${port}/ok`), (e) => e.code === "blocked_url", h);
  }
  assert.deepEqual(hits, [], "no request may reach the server");
  server.close();
});
test("fetcher: blocks literal private IPs", async () => {
  const { server, port, fetcher } = await setup();
  await assert.rejects(fetcher.get(`http://169.254.169.254:${port}/`), (e) => e.code === "blocked_url");
  await assert.rejects(fetcher.get(`http://[::1]:${port}/`), (e) => e.code === "blocked_url");
  server.close();
});
test("fetcher: re-checks every redirect hop", async () => {
  const { server, port, fetcher } = await setup();
  await assert.rejects(fetcher.get(`http://good.test:${port}/to-private-ip`), (e) => e.code === "blocked_url");
  await assert.rejects(fetcher.get(`http://good.test:${port}/to-private-name`), (e) => e.code === "blocked_url");
  server.close();
});
test("fetcher: stops redirect loops and non-2xx", async () => {
  const { server, port, fetcher } = await setup();
  await assert.rejects(fetcher.get(`http://good.test:${port}/loop`), (e) => e.code === "download_failed");
  await assert.rejects(fetcher.get(`http://good.test:${port}/missing`), (e) => e.code === "download_failed");
  server.close();
});
test("default fetcher refuses plain http and non-443 ports without any network", async () => {
  const f = createFetcher();
  await assert.rejects(f.get("http://example.com/a.mp4"), (e) => e.code === "blocked_url");
  await assert.rejects(f.get("https://example.com:8443/a.mp4"), (e) => e.code === "blocked_url");
  await assert.rejects(f.get("https://127.0.0.1/a.mp4"), (e) => e.code === "blocked_url");
});
